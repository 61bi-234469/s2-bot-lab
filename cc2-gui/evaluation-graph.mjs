/* 評価グラフ of the detail metrics: a line of each bot's own judgement over the round. What the numbers are is in
   src-js/match-evaluation.mjs; a view carries the last points of a side as `{ unit, scale, points: [turn, frame, value][], missing }`.
   The functions above `renderEvaluationGraph` touch no page. */

const SVG = "http://www.w3.org/2000/svg", FRAMES = 60;
/* Left and right differ in the dash as well as the colour, so neither is told by the colour alone. */
const SIDES = Object.freeze({ left: { name: "LEFT", short: "L" }, right: { name: "RIGHT", short: "R" } });
const PLOT = Object.freeze({ height: 92, top: 6, bottom: 17, left: 42, right: 66 });
/* A score this far from the middle one is drawn at the edge: the core gives a move that loses at once −1000. */
const SCORE_REACH = 100, SCORE_LEAST_SPAN = 60;
/* Pixels a finger may slip in a tap. */
const TOUCH_SLOP = 6;
const X_STEPS = Object.freeze([1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600]);

export const EVALUATION_NOTES = Object.freeze({
  "win-rate": "勝率は Nold Nlear 自身の見積もりです。両者の合計は 100% になりません。負ける側でも終盤まで 50% 前後のことがあります。",
  score: "スコアは単位のない点数で、勝率ではありません。高いほど自分の盤面が良いという見方です。終盤以外は勝敗の目安になりません。盤面の下の SCORE（置いた手の評価点）とは別の値です。",
});
const MISSING = Object.freeze({
  "not-asked": "この bot の評価は、この対戦では記録していません。評価グラフを選んだまま次のラウンドを始めると出ます。",
  refused: "この core は評価を返しません。",
});
const NO_BOT = "この組み合わせには評価を出す bot がいません。";
const WAITING = "最初の手を待っています。", NO_POINTS = "評価の記録がありません。", IDLE = "対戦を始めると、bot の評価の線が出ます。";

/** `history` with the points of a view: a turn that is there already is replaced. Both are in the order of their turns. */
export function mergePoints(history, points) {
  if (points.length === 0) return history;
  const first = points[0][0];
  let keep = history.length;
  while (keep > 0 && history[keep - 1][0] >= first) keep -= 1;
  return [...history.slice(0, keep), ...points];
}

/** The runs of turns without a gap. */
export function segments(points) {
  const runs = [];
  for (const point of points) {
    if (runs.length > 0 && runs.at(-1).at(-1)[0] + 1 === point[0]) runs.at(-1).push(point);
    else runs.push([point]);
  }
  return runs;
}

/** The sides that share a plot: both in one where their values mean the same, else one each. `sides` are by id, null without an evaluation. */
export function graphGroups({ left, right }) {
  if (left === null || right === null) return [left === null ? [] : ["left"], right === null ? [] : ["right"]].filter((group) => group.length > 0);
  return left.unit === right.unit && left.scale === right.scale ? [["left", "right"]] : [["left"], ["right"]];
}

/** `[low, high]` of a score's axis: tens around every value within SCORE_REACH of the middle one, at least SCORE_LEAST_SPAN apart. */
export function scoreAxis(values) {
  if (values.length === 0) return [-150, -90];
  const middle = [...values].sort((a, b) => a - b)[values.length >> 1], near = values.filter((value) => Math.abs(value - middle) <= SCORE_REACH);
  let low = Math.floor(Math.min(...near) / 10) * 10, high = Math.ceil(Math.max(...near) / 10) * 10;
  while (high - low < SCORE_LEAST_SPAN) { low -= 10; if (high - low < SCORE_LEAST_SPAN) high += 10; }
  return [low, high];
}

/** The marks of the time axis, in seconds from 0: as many round steps as `most` allows. */
export function timeTicks(seconds, most) {
  const step = X_STEPS.find((each) => seconds / each <= most) ?? X_STEPS.at(-1);
  return Array.from({ length: Math.floor(seconds / step) + 1 }, (_, index) => index * step);
}

export function formatEvaluation(unit, value, digits = 0) {
  return unit === "win-rate" ? `${(value * 100).toFixed(digits)}%` : value.toFixed(digits).replace("-", "−");
}
export function formatSeconds(seconds, digits = 0) {
  // Rounded before the minutes are split off: 119.98 is 2:00.0 and not 1:60.0.
  const rounded = Number(seconds.toFixed(digits));
  return rounded < 60 ? `${rounded.toFixed(digits)}秒` : `${Math.floor(rounded / 60)}:${(rounded % 60).toFixed(digits).padStart(digits > 0 ? 3 + digits : 2, "0")}`;
}

/** The point of a side that was decided last at `frame`, null before its first one. */
export function pointAt(points, frame) {
  let found = null;
  for (const point of points) { if (point[1] > frame) break; found = point; }
  return found;
}

/* Of each container: where the pointer is in each plot of a round (`at`), so a redraw under a resting pointer keeps its readout, and how
   its plots move to a place of a replay (`marks`). */
const states = new WeakMap();

/** Words in the place of the plots, by default those before a match. */
export function renderIdleEvaluationGraph(container, text = IDLE) {
  states.delete(container);
  container.replaceChildren(paragraph("evaluation-empty", text));
}

/** Moves the place of a replay to `frame` in the plots that are there, without drawing them again. */
export function moveEvaluationCursor(container, frame) {
  for (const mark of states.get(container)?.marks ?? []) mark(frame);
}

/**
 * Draws the graph into `container`. `sides` are by id `{ name, unit, scale, missing, points }`, with `unit: null` for a player without an
 * evaluation. `width` is that of the container, and plots of two scales stand one above the other where `narrow`. Another `round` begins
 * without the readout of the last one, which a finger leaves behind.
 *
 * `replay` is for a round that is looked at again: `{ end, frame, seek }`, its last frame, the place it is at, and what is called with the
 * frame that is pressed. The values at the right are then those of that place (`moveEvaluationCursor`) and not the last ones.
 */
export function renderEvaluationGraph(container, { sides, width, round, narrow = false, replay = null }) {
  if (states.get(container)?.round !== round) states.set(container, { round, at: [], marks: [] });
  const state = states.get(container);
  state.marks = [];
  const shown = { left: sides.left.unit === null ? null : sides.left, right: sides.right.unit === null ? null : sides.right };
  const groups = graphGroups(shown);
  if (groups.length === 0) {
    container.replaceChildren(paragraph("evaluation-empty", NO_BOT));
    return;
  }
  const end = replay !== null ? Math.max(1, replay.end)
    : Math.max(FRAMES, ...groups.flat().flatMap((id) => (shown[id].points.length > 0 ? [shown[id].points.at(-1)[1]] : [])));
  const gap = 14, each = groups.length === 1 || narrow ? width : Math.floor((width - gap) / 2);
  container.replaceChildren(...groups.map((ids, index) => {
    const figure = document.createElement("div");
    figure.className = "evaluation-figure";
    // Its plot's own width: a long note must not widen it.
    figure.style.width = `${each}px`;
    // A player without an evaluation is named beside the one plot there is.
    const others = groups.length > 1 ? [] : ["left", "right"].filter((id) => !ids.includes(id));
    const names = legend([...ids, ...others].sort(), sides), note = notes(ids, shown);
    // Where the height leaves no line for the note, it is read here.
    names.title = note.title;
    figure.append(names, plot(state, index, ids, shown, { width: each, end, replay }), note);
    return figure;
  }));
}

function paragraph(className, text) {
  const node = document.createElement("p");
  node.className = className;
  node.textContent = text;
  return node;
}

function legend(ids, sides) {
  const node = document.createElement("p");
  node.className = "evaluation-legend";
  node.append(...ids.map((id) => {
    const item = document.createElement("span"), { name, unit } = sides[id];
    if (unit !== null) {
      const key = shape("svg", { width: 22, height: 8, "aria-hidden": "true" });
      key.append(shape("line", { class: "evaluation-line", "data-side": id, x1: 0, x2: 22, y1: 4, y2: 4 }));
      item.append(key);
    }
    item.append(`${SIDES[id].name} ${name} · ${unit === null ? "評価なし" : unit === "win-rate" ? "勝率" : "探索スコア"}`);
    return item;
  }));
  return node;
}

/* One line: what is missing first, then what the numbers mean. The whole of it is the title too. */
function notes(ids, sides) {
  const missing = ids.filter((id) => sides[id].missing !== null).map((id) => `${SIDES[id].name}: ${MISSING[sides[id].missing]}`);
  const text = [...missing, EVALUATION_NOTES[sides[ids[0]].unit]].join(" ");
  const node = paragraph("evaluation-note", text);
  node.title = text;
  return node;
}

function shape(name, attributes, text = null) {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== null) node.textContent = text;
  return node;
}

function plot(state, index, ids, sides, { width, end, replay }) {
  const { unit } = sides[ids[0]], { height, top, bottom, left, right } = PLOT, inner = Math.max(1, width - left - right);
  const [low, high] = unit === "win-rate" ? [0, 1] : scoreAxis(ids.flatMap((id) => sides[id].points.map(([, , value]) => value)));
  const x = (frame) => left + frame / end * inner;
  const y = (value) => top + (high - Math.min(high, Math.max(low, value))) / (high - low) * (height - top - bottom);
  const empty = ids.every((id) => sides[id].points.length === 0) ? (replay === null && ids.some((id) => sides[id].missing === null) ? WAITING : NO_POINTS) : null;
  const box = document.createElement("div");
  box.className = "evaluation-plot";
  if (replay !== null) box.dataset.seek = "";
  const svg = shape("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "img" });

  const levels = unit === "win-rate" ? [0, 0.5, 1] : [low, Math.round((low + high) / 20) * 10, high];
  for (const level of levels) {
    svg.append(shape("line", { class: "evaluation-grid", ...(level === 0.5 ? { "data-middle": "" } : {}), x1: left, x2: left + inner, y1: y(level), y2: y(level) }),
      shape("text", { x: left - 5, y: y(level) + 4, "text-anchor": "end" }, formatEvaluation(unit, level)));
  }
  for (const seconds of timeTicks(end / FRAMES, Math.max(2, Math.floor(inner / 70)))) {
    svg.append(shape("text", { x: x(seconds * FRAMES), y: height - 3, "text-anchor": seconds === 0 ? "start" : "middle" }, formatSeconds(seconds)));
  }
  if (empty !== null) svg.append(shape("text", { x: left + inner / 2, y: height / 2, "text-anchor": "middle" }, empty));

  for (const id of ids) {
    const mark = { "data-side": id };
    for (const run of segments(sides[id].points)) {
      if (run.length === 1) svg.append(shape("circle", { class: "evaluation-dot", ...mark, cx: x(run[0][1]), cy: y(run[0][2]), r: 2 }));
      else svg.append(shape("polyline", { class: "evaluation-line", ...mark, points: run.map(([, frame, value]) => `${x(frame).toFixed(1)},${y(value).toFixed(1)}`).join(" ") }));
    }
    for (const [, frame, value] of sides[id].points) {
      if (value >= low && value <= high) continue;
      const at = y(value), away = value < low ? -7 : 7;
      svg.append(shape("path", { class: "evaluation-dot", ...mark, d: `M${x(frame) - 4} ${at + away}h8l-4 ${-away}z` }));
    }
  }
  // The place of a replay, and the values there; in a match the last ones.
  const place = replay === null ? null : shape("line", { class: "evaluation-place", y1: top, y2: height - bottom });
  if (place !== null) svg.append(place);
  const ends = ids.map((id) => ({ id, point: undefined, dot: shape("circle", { class: "evaluation-end", "data-side": id, r: 4 }), text: shape("text", { class: "evaluation-value", x: left + inner + 8 }) }));
  svg.append(...ends.flatMap(({ dot, text }) => [dot, text]));
  const mark = (frame) => {
    if (place !== null) for (const key of ["x1", "x2"]) place.setAttribute(key, String(x(Math.min(end, Math.max(0, frame)))));
    const points = ends.map(({ id }) => pointAt(sides[id].points, frame));
    if (points.every((point, i) => point === ends[i].point)) return;
    const labels = ends.flatMap((side, i) => {
      side.point = points[i];
      for (const node of [side.dot, side.text]) node.setAttribute("visibility", points[i] === null ? "hidden" : "visible");
      return points[i] === null ? [] : [{ ...side, at: y(points[i][2]) }];
    }).sort((a, b) => a.at - b.at);
    // Two at one height would write over each other.
    if (labels.length === 2 && labels[1].at - labels[0].at < 13) {
      const middle = Math.min(height - bottom - 6, Math.max(top + 8, (labels[0].at + labels[1].at) / 2));
      [labels[0].at, labels[1].at] = [middle - 6.5, middle + 6.5];
    }
    for (const { id, point: [, at, value], dot, text, at: height } of labels) {
      dot.setAttribute("cx", String(x(at)));
      dot.setAttribute("cy", String(y(value)));
      text.setAttribute("y", String(height + 4));
      text.textContent = `${SIDES[id].short} ${formatEvaluation(unit, value)}`;
    }
    svg.setAttribute("aria-label", empty ?? ends.filter(({ point }) => point !== null)
      .map(({ id, point: [turn, , value] }) => `${SIDES[id].name} ${turn}手目 ${formatEvaluation(unit, value, unit === "win-rate" ? 1 : 0)}`).join("、"));
  };
  mark(replay === null ? Infinity : replay.frame);
  state.marks.push(mark);

  const line = shape("line", { class: "evaluation-cursor", y1: top, y2: height - bottom, visibility: "hidden" });
  svg.append(line);
  const readout = document.createElement("div");
  readout.className = "evaluation-readout";
  readout.hidden = true;
  const hovered = state.at;
  const show = (pointer) => {
    hovered[index] = pointer;
    const points = ids.flatMap((id) => sides[id].points);
    line.setAttribute("visibility", pointer === null || points.length === 0 ? "hidden" : "visible");
    readout.hidden = pointer === null || points.length === 0;
    if (readout.hidden) return;
    const asked = (pointer - left) / inner * end;
    const frame = points.reduce((best, [, each]) => (Math.abs(each - asked) < Math.abs(best - asked) ? each : best), points[0][1]);
    line.setAttribute("x1", String(x(frame)));
    line.setAttribute("x2", String(x(frame)));
    readout.replaceChildren(...ids.flatMap((id) => {
      const point = pointAt(sides[id].points, frame);
      return point === null ? [] : [paragraph("", `${SIDES[id].name} ${point[0]}手目 ${formatEvaluation(unit, point[2], 1)}`)];
    }), paragraph("", formatSeconds(frame / FRAMES, 1)));
    const after = x(frame) < left + inner / 2;
    readout.style.left = after ? `${x(frame) + 8}px` : "";
    readout.style.right = after ? "" : `${width - x(frame) + 8}px`;
  };
  const at = (event) => event.clientX - svg.getBoundingClientRect().left;
  const seek = (event) => { replay.seek(Math.min(end, Math.max(0, (at(event) - left) / inner * end))); };
  // Where a finger came down, until it is known to drag along the graph and not to scroll the page.
  let touched = null;
  box.addEventListener("pointermove", (event) => {
    show(at(event));
    if (replay === null || !box.hasPointerCapture(event.pointerId)) return;
    if (touched !== null && Math.abs(at(event) - touched) <= TOUCH_SLOP) return;
    touched = null;
    seek(event);
  });
  box.addEventListener("pointerdown", (event) => {
    show(at(event));
    if (replay === null || event.button !== 0) return;
    // As on the seek bar: a press goes there, and a drag follows the pointer, also outside.
    box.setPointerCapture(event.pointerId);
    touched = event.pointerType === "touch" ? at(event) : null;
    if (touched === null) seek(event);
  });
  // A tap. A scroll ends in `pointercancel` instead.
  box.addEventListener("pointerup", (event) => {
    if (touched !== null) seek(event);
    touched = null;
  });
  box.addEventListener("pointercancel", () => { touched = null; });
  // A finger that is lifted leaves the readout in a match: there is no other way to read it on a phone. In a replay it has moved the
  // place there, whose values stand at the right.
  box.addEventListener("pointerleave", (event) => { if (replay !== null || event.pointerType !== "touch") show(null); });
  box.append(svg, readout);
  show(hovered[index] ?? null);
  return box;
}
