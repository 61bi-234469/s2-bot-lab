/**
 * The DOM builders every field on the page shares.
 *
 * Analysis, match, 1P, and replay fields are the same picture of the same 20
 * visible rows (a match and its replay with the three spawn rows above them), so
 * they are drawn by one set of functions rather than separate implementations
 * that could drift apart. The derived field specification is
 * pure; DOM builders keep only container-keyed caches and read no app state.
 */

import { VISIBLE_ROWS, fits } from "./human-play.mjs";

export { VISIBLE_ROWS };

/* The engine spawns a piece in rows 21 and 22, and every match goes on above row 20, so the boards of a match and of its
   replay show these rows too (`.input-spawn-field` in styles.css draws them above the 20-row field). */
export const MATCH_FIELD_ROWS = 23;

/** The gauge track and the board show the same 20 visible rows. */
export const GAUGE_ROWS = VISIBLE_ROWS;

/** The detail grid under a field: label, metric key, and decimal places. */
export const DETAIL_METRICS = metricDefinitions([
  ["APM", "apm", 2],
  ["PPS", "pps", 2],
  ["VS", "vs", 2],
  ["APP", "app", 3],
  ["DS/Second", "dsSecond", 3],
  ["DS/Piece", "dsPiece", 3],
  ["VS/APM", "vsApm", 3],
  ["Garbage Eff.", "garbageEfficiency", 3],
  ["Cheese Index", "cheeseIndex", 2],
  ["Weighted APP", "weightedApp", 3],
  ["APP+DS/Piece", "appDsPiece", 3],
  ["Area", "area", 2],
  ["Est. TR", "estTr", 1],
  ["Opener", "opener", 2],
  ["Plonk", "plonk", 2],
  ["Stride", "stride", 2],
  ["Inf DS", "infDs", 2],
]);

/** The grid of a live match has the counts of the side's attack and garbage as well. */
export const MATCH_DETAIL_METRICS = metricDefinitions([
  ...DETAIL_METRICS,
  ["ATK", "attack", 0],
  ["CNL", "cancelled", 0],
  ["SENT", "sent", 0],
  ["RECV", "received", 0],
]);

/* The rate columns beside a field. The live match and the replay lead with
   the placement count; the single-player analysis field has no PCS column. */
export const RATE_LEFT_WITH_PIECES = metricDefinitions([
  ["PCS", "pieces", 0],
  ["PPS", "pps", 2],
  ["APM", "apm", 2],
  ["APP", "app", 3],
]);
export const RATE_LEFT = metricDefinitions([
  ["PPS", "pps", 2],
  ["APM", "apm", 2],
  ["APP", "app", 3],
]);
export const RATE_RIGHT = metricDefinitions([
  ["VS", "vs", 2],
  ["AREA", "area", 2],
]);

/* A fixed metric definition list, frozen through its rows, so a renderer can
   key its row structure on the list's identity instead of re-serialising it on
   every frame. Lists that are not frozen this way are compared by content. */
export function metricDefinitions(definitions) {
  return Object.freeze(definitions.map((definition) => Object.freeze([...definition])));
}

const fieldCache = new WeakMap();
const miniCache = new WeakMap();
const nextCache = new WeakMap();
const detailCache = new WeakMap();
const rateCache = new WeakMap();
const gaugeCache = new WeakMap();
const miniSpecs = new Map();
const frozenSignatures = new WeakMap();

export function renderDetailMetrics(container, metrics, definitions = DETAIL_METRICS) {
  renderMetricRows(container, metrics, definitions, detailCache, {
    rowElement: "div",
    valueElement: "dd",
    termElement: "dt",
    termText: (label) => label,
    valueFirst: false,
  });
}

/* `overlay` carries a piece that has not locked - the one a human player is
   moving, the one a replay cursor is watching fall, or a candidate placement a
   thumbnail is previewing. It is drawn over the board rather than into it,
   because the board itself is settled state. `cellElement` exists only for the
   callers that draw a field inside a button, whose content model admits
   phrasing content rather than divs. */
export function matchFieldCellSpec(board, lastPlaced, overlay = null, rows = VISIBLE_ROWS) {
  const placed = new Set((lastPlaced ?? []).map(([x, y]) => `${x}:${y}`));
  const specs = [];
  for (let y = rows - 1; y >= 0; y -= 1) {
    for (let x = 0; x < 10; x += 1) {
      const overlaid = overlay?.get(`${x}:${y}`) ?? null;
      const piece = overlaid?.piece ?? board[y][x];
      const isPlaced = overlaid === null && piece !== null && placed.has(`${x}:${y}`);
      specs.push({
        className: `cell${piece ? " filled" : ""}`
        + (overlaid === null ? "" : `${overlaid.ghost ? " ghost" : " active"}${overlaid.edges}`)
        + (isPlaced ? ` placed${outerEdges(placed, x, y)}` : ""),
        piece: piece ? String(piece) : null,
      });
    }
  }
  return specs;
}

export function renderMatchField(container, board, lastPlaced, overlay = null, { cellElement = "div", rows = VISIBLE_ROWS } = {}) {
  const specs = matchFieldCellSpec(board, lastPlaced, overlay, rows);
  let cached = fieldCache.get(container);
  if (!validFieldCache(container, cached, cellElement, specs.length)) {
    const cells = specs.map(() => document.createElement(cellElement));
    container.replaceChildren(...cells);
    cached = { cellElement, cells, specs: Array(specs.length).fill(null) };
    fieldCache.set(container, cached);
  }
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    const previous = cached.specs[index];
    const cell = cached.cells[index];
    if (!sameCellSpec(previous, spec) || !cellMatchesSpec(cell, spec)) applyCellSpec(cell, spec);
  }
  cached.specs = specs;
}

/* Only the cells inside the visible field are drawn, but the rim of a piece
   half above it is still computed from all four cells, so the part that is on
   screen keeps the outline of the whole tetromino. */
export function addOverlayPiece(overlay, cells, piece, ghost) {
  const keys = new Set(cells.map(([x, y]) => `${x}:${y}`));
  for (const [x, y] of cells) {
    overlay.set(`${x}:${y}`, { piece, ghost, edges: outerEdges(keys, x, y) });
  }
}

export function renderNextList(container, pieces) {
  const key = JSON.stringify(pieces);
  let cached = nextCache.get(container);
  if (cached?.key !== key || !validDirectChildren(container, cached?.items, "div")) {
    const items = pieces.map((piece) => {
      const item = document.createElement("div");
      item.className = "mini-box";
      renderMini(item, piece);
      return item;
    });
    container.replaceChildren(...items);
    cached = { key, items };
    nextCache.set(container, cached);
    return;
  }
  for (let index = 0; index < pieces.length; index += 1) {
    const item = cached.items[index];
    if (item.className !== "mini-box") item.className = "mini-box";
    renderMini(item, pieces[index]);
  }
}

/** Display-only landing projection from the referee's current cells. */
export function inputPieceOverlay(board, cells, piece, showGhost = true) {
  const overlay = new Map();
  if (!piece || !Array.isArray(cells) || cells.length !== 4) return overlay;
  if (showGhost && fits(board, cells)) {
    let landing = cells;
    for (;;) {
      const lower = landing.map(([x, y]) => [x, y - 1]);
      if (!fits(board, lower)) break;
      landing = lower;
    }
    addOverlayPiece(overlay, landing, piece, true);
  }
  addOverlayPiece(overlay, cells, piece, false);
  return overlay;
}

export function renderMini(container, piece) {
  const spec = cachedMiniSpec(piece);
  let cached = miniCache.get(container);
  if (cached?.piece !== piece || !validMiniCache(container, cached, spec.cells.length)) {
    const grid = document.createElement("div");
    const cells = spec.cells.map(() => document.createElement("span"));
    grid.append(...cells);
    container.replaceChildren(grid);
    cached = { piece, grid, cells };
    miniCache.set(container, cached);
  }
  if (cached.grid.className !== "mini-grid") cached.grid.className = "mini-grid";
  if (cached.grid.getAttribute("data-piece") !== spec.piece) {
    cached.grid.setAttribute("data-piece", spec.piece);
  }
  setStyleProperty(cached.grid, "--mini-cols", spec.cols);
  setStyleProperty(cached.grid, "--mini-rows", spec.rows);
  for (let index = 0; index < spec.cells.length; index += 1) {
    if (cached.cells[index].className !== spec.cells[index]) {
      cached.cells[index].className = spec.cells[index];
    }
  }
}

/* The spec is a pure function of the piece, and HOLD and NEXT draw five or six
   of them on every frame; only the handful of distinct pieces is ever built. */
function cachedMiniSpec(piece) {
  let spec = miniSpecs.get(piece);
  if (spec === undefined) {
    spec = miniSpec(piece);
    miniSpecs.set(piece, spec);
  }
  return spec;
}

function miniSpec(piece) {
  const cells = piece ? previewCells(piece) : [];
  // The grid spans the piece's own bounding box rather than the full 4x2 area,
  // so a three-wide piece is not left-aligned and the flat I is not stuck to
  // the top: the enclosing box centres whatever the grid actually is. An empty
  // hold keeps the full 4x2 so the box does not collapse.
  const bounds = cells.length === 0 ? { minX: 0, maxX: 3, minY: 0, maxY: 1 } : {
    minX: Math.min(...cells.map(([x]) => x)),
    maxX: Math.max(...cells.map(([x]) => x)),
    minY: Math.min(...cells.map(([, y]) => y)),
    maxY: Math.max(...cells.map(([, y]) => y)),
  };
  const cols = String(bounds.maxX - bounds.minX + 1);
  const rows = String(bounds.maxY - bounds.minY + 1);
  const occupied = new Set(cells.map(([x, y]) => `${x}:${y}`));
  const cellClasses = [];
  for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      cellClasses.push(`mini-cell${occupied.has(`${x}:${y}`) ? " filled" : ""}`);
    }
  }
  return { piece: piece == null ? "" : String(piece), cols, rows, cells: cellClasses };
}

export function previewCells(piece) {
  const offsets = {
    I: [[0, 0], [1, 0], [2, 0], [3, 0]], O: [[1, 0], [2, 0], [1, 1], [2, 1]],
    T: [[0, 0], [1, 0], [2, 0], [1, 1]], L: [[0, 0], [1, 0], [2, 0], [2, 1]],
    J: [[0, 0], [1, 0], [2, 0], [0, 1]], S: [[0, 0], [1, 0], [1, 1], [2, 1]],
    Z: [[0, 1], [1, 1], [1, 0], [2, 0]],
  };
  return offsets[piece];
}

// Only the edges facing away from the rest of the tetromino are drawn, so the
// four cells read as one piece instead of four outlined squares.
export function outerEdges(cells, x, y) {
  return (cells.has(`${x}:${y + 1}`) ? "" : " et")
    + (cells.has(`${x + 1}:${y}`) ? "" : " er")
    + (cells.has(`${x}:${y - 1}`) ? "" : " eb")
    + (cells.has(`${x - 1}:${y}`) ? "" : " el");
}

// The gauge is the queued rise, not the board: only garbage that has been
// accepted but not yet tanked into the field is shown, capped at the 20 visible
// rows so a large pending stack cannot overflow the track.
//
// One segment per incoming attack, stacked from the bottom in arrival order and
// separated by a rule, so a 4+2 rise is not read as a single 6. The track is a
// 20-row grid covering exactly the same box as the field beside it, which is
// what makes one gauge row the height of one board cell.
export function renderGarbageGauge(container, packets, owner) {
  const pending = packets.reduce((total, packet) => total + packet.amount, 0);
  const tankable = packets.reduce((total, packet) => total + (packet.ready === false ? 0 : packet.amount), 0);
  const specs = [];
  let stacked = 0;
  for (const packet of packets) {
    const rows = Math.min(packet.amount, GAUGE_ROWS - stacked);
    if (rows <= 0) break;
    specs.push({
      // A packet is tankable as a whole: Triangle's queue never exposes a
      // partly mature packet. Older callers only provide `amount`, so preserve
      // their solid gauge by treating an omitted readiness flag as ready.
      className: `gauge-segment${packet.ready === false ? " not-ready" : ""}`,
      // Row 1 is the top of the track, so a segment sitting on `stacked` rows of
      // earlier garbage ends that many rows above the bottom.
      gridRow: `${GAUGE_ROWS + 1 - stacked - rows} / span ${rows}`,
    });
    stacked += rows;
  }
  // The gauge changes only when an attack arrives, matures, cancels or rises;
  // the same segments still in place are left alone instead of rebuilt.
  const cached = gaugeCache.get(container);
  if (!validGaugeCache(container, cached, specs)) {
    const segments = specs.map(({ className, gridRow }) => {
      const segment = document.createElement("div");
      segment.className = className;
      segment.style.gridRow = gridRow;
      return segment;
    });
    container.replaceChildren(...segments);
    gaugeCache.set(container, { segments });
  }
  const label = `${owner} incoming garbage: ${pending} rows in ${packets.length} attacks, ${tankable} active now`;
  if (container.dataset.pending !== String(pending)) container.dataset.pending = String(pending);
  if (container.dataset.tankable !== String(tankable)) container.dataset.tankable = String(tankable);
  if (container.getAttribute?.("aria-label") !== label) container.setAttribute("aria-label", label);
}

function validGaugeCache(container, cached, specs) {
  return cached?.segments.length === specs.length
    && validDirectChildren(container, cached.segments, "div")
    && cached.segments.every((segment, index) => segment.className === specs[index].className
      && segment.style.gridRow === specs[index].gridRow);
}

export function renderFieldRateStats(container, metrics, definitions) {
  renderMetricRows(container, metrics, definitions, rateCache, {
    rowElement: "span",
    valueElement: "b",
    termElement: "small",
    termText: (label) => ` ${label}`,
    valueFirst: true,
  });
}

function validFieldCache(container, cached, cellElement, count) {
  return cached?.cellElement === cellElement
    && cached.cells.length === count
    && validDirectChildren(container, cached.cells, cellElement);
}

function validDirectChildren(container, children, elementName) {
  if (!children || container.children.length !== children.length) return false;
  const expectedTag = elementName.toUpperCase();
  return children.every((child, index) => child.parentNode === container
    && container.children[index] === child
    && child.tagName === expectedTag);
}

function sameCellSpec(left, right) {
  return left?.className === right.className && left?.piece === right.piece;
}

function cellMatchesSpec(cell, spec) {
  return cell.className === spec.className && cell.getAttribute("data-piece") === spec.piece;
}

function applyCellSpec(cell, spec) {
  if (cell.className !== spec.className) cell.className = spec.className;
  const actualPiece = cell.getAttribute("data-piece");
  if (spec.piece === null) {
    if (actualPiece !== null) cell.removeAttribute("data-piece");
  } else if (actualPiece !== spec.piece) {
    cell.setAttribute("data-piece", spec.piece);
  }
}

function validMiniCache(container, cached, cellCount) {
  return cached?.grid?.parentNode === container
    && container.children.length === 1
    && container.children[0] === cached.grid
    && cached.grid.tagName === "DIV"
    && cached.cells?.length === cellCount
    && validDirectChildren(cached.grid, cached.cells, "span");
}

function setStyleProperty(element, name, value) {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}

function metricSignature(definitions) {
  if (!Object.isFrozen(definitions) || !definitions.every(Object.isFrozen)) return JSON.stringify(definitions);
  let signature = frozenSignatures.get(definitions);
  if (signature === undefined) {
    signature = JSON.stringify(definitions);
    frozenSignatures.set(definitions, signature);
  }
  return signature;
}

function validMetricCache(container, cached, options) {
  if (!validDirectChildren(container, cached?.rows, options.rowElement)) return false;
  const expectedValueTag = options.valueElement.toUpperCase();
  const expectedTermTag = options.termElement.toUpperCase();
  return cached.rows.every((row, index) => {
    const { value, term } = cached.fields[index];
    const expected = options.valueFirst ? [value, term] : [term, value];
    return row.children.length === 2
      && row.children[0] === expected[0]
      && row.children[1] === expected[1]
      && value.parentNode === row
      && term.parentNode === row
      && value.tagName === expectedValueTag
      && term.tagName === expectedTermTag;
  });
}

function renderMetricRows(container, metrics, definitions, cache, options) {
  const signature = metricSignature(definitions);
  let cached = cache.get(container);
  if (cached?.signature !== signature || !validMetricCache(container, cached, options)) {
    const rows = [];
    const fields = [];
    for (const [label] of definitions) {
      const row = document.createElement(options.rowElement);
      const value = document.createElement(options.valueElement);
      const term = document.createElement(options.termElement);
      if (options.valueFirst) row.append(value, term);
      else row.append(term, value);
      rows.push(row);
      fields.push({ value, term });
    }
    container.replaceChildren(...rows);
    cached = { signature, rows, fields };
    cache.set(container, cached);
  }
  definitions.forEach(([label, key, digits], index) => {
    const { value, term } = cached.fields[index];
    const desiredTerm = options.termText(label);
    const desiredValue = formatMetric(metrics?.[key], digits);
    if (term.textContent !== desiredTerm) term.textContent = desiredTerm;
    if (value.textContent !== desiredValue) value.textContent = desiredValue;
  });
}

export function formatMetric(value, digits) {
  return Number.isFinite(value) ? value.toFixed(digits) : "—";
}

function shownInputCount(value) {
  return Number.isFinite(value) ? value : 0;
}

function shownInputValue(value) {
  return value === null || value === undefined || value === "" ? "—" : String(value);
}

function shownInputOffset(value) {
  return Array.isArray(value) && value.length === 2
    ? `[${value.map(shownInputValue).join(", ")}]`
    : "—";
}

/** RG / RG-CB (EXPERIMENTAL): how often the spike re-rank changed the core's move, and the time it added; "" on a side without it.
 * `auto` (outside TTRM INPUT) is what PPS BAND AUTO made of it: "rg-cb-untimed", "unavailable" or "fallback" (src-js/match-rg-cb.mjs).
 * `cached` is absent outside TTRM INPUT, where nothing is computed ahead. */
function formatRgTooltip(rg) {
  if (rg === null || typeof rg !== "object" || !Number.isFinite(rg.decisions)) return "";
  const share = rg.decisions > 0 ? ` (${(100 * rg.changed / rg.decisions).toFixed(1)}%)` : "";
  const wait = rg.decisions > 0 ? `${(rg.ms / rg.decisions).toFixed(1)}ms` : "—";
  const reused = rg.cached === undefined ? "" : ` / 計算結果の再利用 ${rg.cached}回`;
  const counterattack = rg.mode === "rg-cb" ? `（うち CB ${rg.cbChanged ?? 0}回 / CB 発動 ${rg.cbInvoked ?? 0}回）` : "";
  const lines = rg.auto === undefined ? [] : [rg.auto === "rg-cb-untimed" ? untimedBandText(rg.perMoveBudget)
    : rg.auto === "fallback" ? bandFallbackText(rg.fallback) : BAND_UNAVAILABLE_TEXT];
  if (rg.auto !== "unavailable") lines.push(`${rg.mode === "rg-cb" ? "RG-CB" : "RG"}（実験的）: 判断 ${rg.decisions}回 / 手を変えた ${rg.changed}回${share}${counterattack} / 待ち 平均 ${wait}${reused}`);
  // Without the form only the side's own PER-MOVE BUDGET still counts.
  if (rg.auto !== "unavailable" || rg.perMoveBudget?.half + rg.perMoveBudget?.same + rg.perMoveBudget?.double > 0) lines.push(...perMoveBudgetLines(rg.perMoveBudget));
  return lines.join("\n");
}
/** PER-MOVE BUDGET (present only while it is on): the per-move limits the core's searches took. */
function perMoveBudgetLines(perMove) {
  if (!perMove || typeof perMove !== "object" || !Number.isFinite(perMove.half)) return [];
  return [`PER-MOVE BUDGET: 探索 ${perMove.half + perMove.same + perMove.double}回 / 半分 ${perMove.half} / そのまま ${perMove.same} / 2倍 ${perMove.double}`];
}
// PPS BAND AUTO in the tooltip: `atTurn` counts the pieces placed before the first move without RG-CB.
const untimedBandText = (perMove) => `PPS BAND AUTO: 1 手の時間を数えない対局 → RG-CB（実験的）${perMove ? "+ PER-MOVE BUDGET " : ""}の動き`;
const BAND_UNAVAILABLE_TEXT = "PPS BAND AUTO: RG-CB の探索を起動できなかったため、この対局は OFF のときと同じ動きです";
const bandFallbackText = (fallback) =>
  `PPS BAND AUTO: RG-CB の探索が対局の途中で失敗したため、${Number.isSafeInteger(fallback?.atTurn) ? `${fallback.atTurn + 1} 手目から` : "途中から"} OFF のときと同じ動きに切り替えました`;

/** What a side's tooltip is made from, null on a person's side. Outside TTRM INPUT a side has no input execution, only what RG-CB
 * (EXPERIMENTAL) did on it (`rg`, present while it plays there). */
export function inputExecutionSource(bot) {
  return bot.type === "human" ? null : bot.inputExecution ?? (bot.rg ? { matchRg: bot.rg } : null);
}

/**
 * Keep the input execution details available from the tooltip of a side's name.
 * The match view owns the data, while this formatter keeps the tooltip's
 * labels and missing-value behavior in one small, testable display helper.
 * `{ matchRg }` is a side outside TTRM INPUT, where only the RG-CB counts exist.
 */
export function formatInputExecutionTooltip(inputExecution) {
  if (inputExecution === null || typeof inputExecution !== "object") return "";
  if (Object.hasOwn(inputExecution, "matchRg")) return formatRgTooltip(inputExecution.matchRg);
  const lines = [
    `入力計画と接地: 計画 ${shownInputCount(inputExecution.plannedLocks)}手 / 代替 ${shownInputCount(inputExecution.fallbackLocks)}手 / 自然接地 ${shownInputCount(inputExecution.naturalLocks)}手`,
    `公開状態の不一致 ${shownInputCount(inputExecution.publicStateMismatches)}回 / 遅延応答 ${shownInputCount(inputExecution.lateResponses)}回 / 再計画 ${shownInputCount(inputExecution.replans)}回`,
  ];
  const fallback = inputExecution.lastFallback;
  if (Number.isFinite(inputExecution.inputPlanReuses)) {
    lines.push(`入力経路の再利用 ${inputExecution.inputPlanReuses}回 / 判断処理累計 ${shownInputCount(inputExecution.decisionMs).toFixed(1)}ms / 経路処理累計 ${shownInputCount(inputExecution.planningMs).toFixed(1)}ms`);
    const samples = inputExecution.incomingWaitSamples;
    const mean = samples > 0 ? `${(inputExecution.incomingWaitFrames * 1000 / 60 / samples).toFixed(1)}ms` : '—';
    lines.push(`せり上がり量の更新→次の入力: 平均 ${mean} / 最大 ${(shownInputCount(inputExecution.incomingWaitMaxFrames) * 1000 / 60).toFixed(1)}ms / ${samples ?? 0}件（PPS待機を含む）`);
  }
  if (inputExecution.resolutionOutcomes) {
    const counts = inputExecution.resolutionOutcomes;
    const decisions = Object.values(counts).reduce((sum, count) => sum + count, 0);
    const rate = (count, total) => total > 0 ? `${count}/${total} (${(100 * count / total).toFixed(1)}%)` : '—';
    lines.push(`第1候補実行 / 経路判定: ${rate(inputExecution.plannedLocks - inputExecution.fallbackLocks, decisions)}`);
    lines.push(`次候補選択 / 経路判定: ${rate(counts.fallback, decisions)}`);
    lines.push(`経路未発見 ${counts.notFound}回 / 予測失効 ${counts.stale}回`);
    lines.push(`PPS期限超過 / PPS有効接地: ${rate(inputExecution.deadlineExceededLocks, inputExecution.pacedLocks)}`);
    // Before the frame the pace asks for, whatever the reason; CRISIS PACE's own early locks have their row below.
    if (Number.isFinite(inputExecution.earlyLocks)) lines.push(`PPS期限より早い接地 / PPS有効接地: ${rate(inputExecution.earlyLocks, inputExecution.pacedLocks)}`);
  }
  // FRESH INCOMING: plans dropped and decided again because the incoming rows changed (present only while ON).
  if (Number.isFinite(inputExecution.incomingRedecisions)) {
    lines.push(`FRESH INCOMING: 決め直し ${inputExecution.incomingRedecisions}回 / 古いせり上がり量のまま置いた手 ${shownInputCount(inputExecution.incomingStaleAdoptions)}回`);
  }
  // LOW PPS BOOST (present only while ON): the selections the side was raised to, or that it does not apply.
  if (Number.isFinite(inputExecution.lowPpsBoostSelections)) {
    lines.push(inputExecution.lowPpsBoostSelections > 0
      ? `LOW PPS BOOST: SELECTION LIMIT ${inputExecution.lowPpsBoostSelections.toLocaleString('en-US')} selections`
      : 'LOW PPS BOOST: この設定では働きません');
  }
  // PPS BAND AUTO (present only while ON): the form the round's PPS LIMIT picked, or that its RG-CB could not start.
  if (typeof inputExecution.ppsBandAuto === "string") {
    lines.push(inputExecution.ppsBandAuto === "rg-cb-fresh" ? "PPS BAND AUTO: PPS LIMIT 1 以下 → RG-CB（実験的）+ FRESH INCOMING の動き"
      : inputExecution.ppsBandAuto === "rg-cb" ? "PPS BAND AUTO: PPS LIMIT 1 より大きく 10 以下 → RG-CB（実験的）の動き"
      : inputExecution.ppsBandAuto === "rg-cb-untimed" ? untimedBandText(inputExecution.perMoveBudget)
      : inputExecution.ppsBandAuto === "unavailable" ? BAND_UNAVAILABLE_TEXT
      : inputExecution.ppsBandAuto === "fallback" ? bandFallbackText(inputExecution.ppsBandFallback)
      : "PPS BAND AUTO: この設定では働きません");
  }
  // CRISIS PACE (present only where it applies): early locks and banked frames.
  const crisisPace = inputExecution.crisisPace;
  if (crisisPace && typeof crisisPace === "object" && Number.isFinite(crisisPace.earlyLocks)) {
    lines.push(`CRISIS PACE: 早めに置いた手 ${crisisPace.earlyLocks}回（計 ${crisisPace.earlyFrames}F） / 貯めた時間 計 ${crisisPace.savedFrames}F`);
  }
  lines.push(...perMoveBudgetLines(inputExecution.perMoveBudget));
  // REAL SPAWN: present only while ON.
  if (inputExecution.realSpawn === true) lines.push("REAL SPAWN: 実際の出現位置から探索しています");
  // The experimental network bot (present only on its side): how it computes, what its searches came to, and the pieces it left to gravity.
  const network = inputExecution.network;
  if (network && typeof network === "object" && Number.isFinite(network.moves)) {
    const mean = network.moves > 0 ? `平均 ${(network.visits / network.moves).toFixed(0)} / 直近 ${network.lastVisits}` : "—";
    const thought = network.moves > 0 ? `${(network.searchMs / network.moves).toFixed(0)}ms` : "—";
    const { hold = 0, unplayable = 0, candidates = 0, unreached = 0 } = network.noInput ?? {};
    lines.push(`網（実験）: 方式 ${network.backend} / 先読み ${network.moves}回 / 訪問 ${mean} / 時間 平均 ${thought} / 時間で打ち切り ${network.timeCuts}回`);
    lines.push(`網（実験）: 入力なし ${hold + unplayable + candidates + unreached}回（届く置き場所なし ${unreached} / 扱えない盤面 ${unplayable} / 候補なし ${candidates} / HOLD 使用済み ${hold}） / 取り消し ${network.cancelled}回 / 相手を仮定 ${network.assumedScreens}回`);
    if (Number.isFinite(network.timeShortened)) lines.push(`網（実験）: 自然接地に合わせて先読みを短くした回数 ${network.timeShortened}回`);
    const { searching = 0, planning = 0, lapsed = 0, noMove = 0, unreached: unreachable = 0, other = 0 } = network.noKeyLocks ?? {};
    const noKey = searching + planning + lapsed + noMove + unreachable + other;
    if (noKey > 0) lines.push(`網（実験）: 入力なしの自然接地 ${noKey}回（先読みの答え待ち ${searching} / 経路の計画中 ${planning} / 計画が間に合わず失効 ${lapsed} / 置ける手なし ${noMove} / 届く置き場所なし ${unreachable} / その他 ${other}）`);
  }
  const rg = formatRgTooltip(inputExecution.rg);
  if (rg !== "") lines.push(rg);
  if (fallback === null || typeof fallback !== "object") return lines.join("\n");

  const candidate = fallback.preferredCandidate ?? {};
  const witness = candidate.rotationWitness ?? {};
  lines.push(`直近の代替理由: ${shownInputValue(fallback.reason)}`);
  lines.push(`優先候補: ${shownInputValue(candidate.piece)} / 回転 ${shownInputValue(candidate.rotation)} / スピン ${shownInputValue(candidate.spin)} / ${shownInputValue(candidate.lines)}ライン`);
  lines.push(`回転証拠: 種類 ${shownInputValue(witness.class)} / キック ${shownInputValue(witness.kickId)} / 移動量 ${shownInputOffset(witness.kickOffset)}`);
  const pieceNumber = Number.isSafeInteger(fallback.pieceIndex) ? fallback.pieceIndex + 1 : null;
  lines.push(`代替接地: ${shownInputValue(pieceNumber)}手目 / ${shownInputValue(fallback.frame)}フレーム`);
  return lines.join("\n");
}

export function renderChainCounter(node, label, shown, active) {
  node.textContent = `${label} ${shown}`;
  node.dataset.active = String(active);
}

// Canonical state keeps the chain counter one ahead of the one the engine
// shows: Engine.stats.b2b is -1 with no chain and 0 after the first B2B-eligible
// clear, which canonical state stores as 0 and 1. The viewer shows the engine's
// counting, because that is the number the Surge threshold is quoted against.
export function shownB2b(b2b) {
  return b2b > 0 ? b2b - 1 : "—";
}

// The combo counter carries the same +1 as the B2B one, and one clear on its own
// is not a combo: canonical 1 is the first clear and stays blank, so the counter
// opens at 1 on the second clear in a row.
export function shownCombo(combo) {
  return combo > 1 ? combo - 1 : "—";
}
