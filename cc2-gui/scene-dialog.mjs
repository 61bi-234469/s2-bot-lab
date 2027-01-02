/**
 * The dialog that takes the scene of a replay to another tab: first what it is for, an analysis or a match, then which boards go along.
 */

import { VISIBLE_ROWS, renderMatchField } from "./field-render.mjs";
import { boardFromCells } from "./game.mjs";

const SIDES = Object.freeze(["left", "right"]);
const EMPTY_BOARD = boardFromCells("_".repeat(400));
const USES = Object.freeze({
  analysis: { about: "候補手を見る", lead: "解析する盤面", rule: "どちらか1つ", take: "解析する" },
  match: { about: "続きを打つ", lead: "移す盤面", rule: "外した側は空から開始", take: "対戦に反映" },
});

/**
 * Wires the dialog. `onAnalyze` gets the side to analyse, `onStartMatch` gets `{ left, right }`, the position of a side that goes along and
 * null for the other. `show` of the result takes a scene `{ left, right, matchGoesOn }`, each side with `{ turn, board, position, refusal }`:
 * `refusal` has for each use why the side cannot be used for it, or "". `close` is for when that scene is no longer the one on screen.
 */
export function initSceneDialog({ onAnalyze, onStartMatch }) {
  const element = (name) => document.getElementById(`scene-${name}`);
  const dialog = element("dialog"), take = element("take");
  // It opens on what it was last used for. `chosen` has the sides of each use, as the two are ticked apart from each other.
  let scene = null, use = "analysis", chosen = null;
  const refusal = (name) => (name === "match" && scene.matchGoesOn ? "対戦の途中" : SIDES.some((side) => scene[side].refusal[name] === "") ? "" : scene.left.refusal[name]);

  function render() {
    for (const name of Object.keys(USES)) {
      element(name).checked = name === use;
      element(name).disabled = refusal(name) !== "";
      element(`${name}-about`).textContent = refusal(name) || USES[name].about;
    }
    element("lead").textContent = USES[use].lead;
    element("rule").textContent = USES[use].rule;
    for (const side of SIDES) {
      const { turn, board, refusal: reasons } = scene[side], input = element(side), picked = chosen[use].has(side);
      // One board is analysed, and a match takes one or both.
      input.type = use === "analysis" ? "radio" : "checkbox";
      input.disabled = reasons[use] !== "";
      input.checked = picked;
      element(`${side}-turn`).textContent = turn === null ? "" : `${turn}手目`;
      element(`${side}-reason`).textContent = reasons[use];
      // In a match the other side starts on the empty board that is shown.
      renderMatchField(element(`${side}-preview`), board === null || (use === "match" && !picked) ? EMPTY_BOARD : boardFromCells(board), [], null, { rows: VISIBLE_ROWS });
    }
    take.textContent = USES[use].take;
    take.disabled = refusal(use) !== "" || chosen[use].size === 0;
  }

  for (const name of Object.keys(USES)) {
    element(name).addEventListener("change", () => {
      use = name;
      render();
    });
  }
  for (const side of SIDES) {
    element(side).addEventListener("change", () => {
      if (use === "analysis") chosen.analysis = new Set([side]);
      else if (!chosen.match.delete(side)) chosen.match.add(side);
      render();
    });
  }
  // Enter on a choice would press the form's first button, which closes the dialog.
  element("form").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !["radio", "checkbox"].includes(event.target.type)) return;
    event.preventDefault();
    if (!take.disabled) take.click();
  });
  // Not on "close": a busy page delivers that event up to half a second after the press. Closed first, as the page behind an
  // open dialog takes no focus.
  element("form").addEventListener("submit", (event) => {
    if (event.submitter !== take || take.disabled) return;
    event.preventDefault();
    dialog.close();
    if (use === "analysis") onAnalyze([...chosen.analysis][0]);
    else onStartMatch(Object.fromEntries(SIDES.map((side) => [side, chosen.match.has(side) ? scene[side].position : null])));
  });

  const show = (next) => {
    scene = next;
    const usable = (name) => SIDES.filter((side) => scene[side].refusal[name] === "");
    chosen = { analysis: new Set(usable("analysis").slice(0, 1)), match: new Set(usable("match")) };
    if (refusal(use) !== "") use = use === "analysis" ? "match" : "analysis";
    render();
    dialog.showModal();
  };
  return { show, close: () => dialog.close() };
}
