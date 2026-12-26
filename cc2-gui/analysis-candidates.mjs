/**
 * The candidate list under the Single Analysis deck.
 *
 * A proposer ranks every root placement it considered, not only the one it
 * plays. This module turns that ranked list into rows the deck can show - each
 * row a thumbnail of the field the candidate was proposed for, with the
 * candidate laid over it, plus what the S2 Simulator says that placement does -
 * and reads nothing outside the arguments it is handed.
 *
 * Nothing here decides or applies a move. A row is a proposal the viewer can
 * hold; the deck's 進む is the only thing that commits one.
 */

import {
  canonicalPlacementToGuiMove,
  simpleAnalysisToVerification,
} from "./analysis-proposal.mjs";
import { addOverlayPiece, renderMatchField } from "./field-render.mjs";
import { clearLabel, placementCells } from "./game.mjs";

/* The strict prefix width the S2 selectors themselves rank, so the list can
   never ask a proposer for more candidates than the engines read. */
export const CANDIDATE_COUNT_LIMIT = 16;

/**
 * Rows for the simple S2 bot, whose analysis already carries a verified
 * transition per candidate: nothing needs re-verifying against the Simulator
 * that produced it.
 */
export function simpleAnalysisCandidateRows(analysis, count) {
  return analysis.moves.slice(0, count).map((candidate) => {
    const verification = simpleAnalysisToVerification({ ...analysis, moves: [candidate] });
    return {
      move: canonicalPlacementToGuiMove(
        candidate.placement,
        verification.transition.lockResult.spin,
      ),
      verification,
    };
  });
}

/** Two proposals are the same candidate when they name the same locked pose. */
export function moveIdentity(move) {
  const { type, orientation, x, y } = move.location;
  return `${type}:${orientation}:${x}:${y}`;
}

/**
 * Rows for an F14-core (champion family) bot, built on the host from the
 * core's ranking and root values (`src-js/champion-analysis-candidates.mjs`).
 * The AI's own numbers travel with the row; the S2 outcome is the row's
 * verification, exactly as for the other proposers.
 */
export function championCandidateRowsForDeck(hostRows) {
  const best = hostRows.find((row) => Number.isFinite(row.value))?.value ?? null;
  return hostRows.map((row) => ({
    move: row.verification?.move ?? row.move,
    verification: row.verification ?? null,
    reason: row.reason ?? null,
    ai: {
      cc2Rank: row.cc2Rank,
      value: row.value,
      valueGap: best === null || !Number.isFinite(row.value) ? null : row.value - best,
      drawShare: row.drawShare,
      solvency: row.solvency,
      solvent: row.solvent,
      selected: row.selected === true,
      rescue: row.rescue === true,
    },
  }));
}

const ACTUAL_BADGE = "実戦の手";
const THUMBNAIL_ROWS = 10;

/**
 * The text of one row. A row whose witness the Simulator refused keeps its pose
 * and carries the refusal instead of an outcome, because "this candidate cannot
 * be verified" is itself what the list has to report.
 */
export function describeCandidate(row, currentPiece) {
  const { type, orientation, x, y } = row.move.location;
  const summary = {
    piece: `${type} · ${orientation.toUpperCase()}`,
    position: `(${x}, ${y})`,
    // CC2 may propose the HOLD piece, so the row says where the mino came from
    // rather than leaving it to be inferred from the thumbnail's colour.
    fromHold: type !== currentPiece,
    outcome: null,
    score: null,
    reason: row.reason ?? null,
    badges: [],
    aiScore: null,
    aiDetail: null,
    searchShare: null,
    solvency: null,
  };
  const ai = row.ai ?? null;
  if (ai !== null) {
    if (ai.selected) summary.badges.push(ai.rescue ? "AI の選択 · RESCUE" : "AI の選択");
    if (Number.isFinite(ai.value)) {
      summary.aiScore = `CC2 ${ai.value.toFixed(2)}`;
      summary.aiDetail = ai.valueGap === null || ai.valueGap === 0 ? "最高評価" : `差 ${ai.valueGap.toFixed(2)}`;
    }
    if (Number.isInteger(ai.cc2Rank)) summary.aiDetail = [summary.aiDetail, `CC2 順位 #${ai.cc2Rank + 1}`].filter(Boolean).join(" · ");
    if (Number.isFinite(ai.drawShare)) summary.searchShare = ai.drawShare;
    if (Number.isFinite(ai.solvency)) summary.solvency = { text: `SOLVENCY ${ai.solvency}`, solvent: ai.solvent !== false };
  }
  if (row.actual === true) summary.badges.push(ACTUAL_BADGE);
  if (row.verification === null) return summary;
  const lock = row.verification.transition.lockResult;
  const clear = clearLabel(lock.spin, lock.lines, lock.perfectClear) || "消去なし";
  const attack = row.verification.transition.attackStages.outgoingBeforeCancel;
  summary.outcome = `${clear} · ${attack} ATK`;
  summary.score = `S2 ${row.verification.comparison.score.toFixed(2)}`;
  return summary;
}

export function renderCandidateList(container, rows, { board, currentPiece, onSelect, onCommit = null }) {
  container.replaceChildren(...rows.map((row, index) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "candidate-item";
    item.dataset.index = String(index);
    item.setAttribute("aria-pressed", "false");

    const summary = describeCandidate(row, currentPiece);
    if (row.ai?.selected) item.dataset.selected = "true";
    if (row.actual === true) item.dataset.actual = "true";

    const thumb = document.createElement("span");
    thumb.className = "candidate-thumb";
    renderCandidateThumbnail(thumb, board, row.move);

    const name = document.createElement("span");
    name.className = "candidate-name";
    name.append(
      line("span", `#${index + 1}`, "candidate-rank"),
      line("strong", summary.piece),
      line("small", summary.position),
      ...(summary.fromHold ? [line("small", "← HOLD", "candidate-hold")] : []),
      ...summary.badges.map((badge) => {
        const node = line("span", badge, "candidate-badge");
        if (badge === ACTUAL_BADGE) node.dataset.kind = "actual";
        return node;
      }),
    );

    // What the AI thinks of the move on the left, what the move does on the right.
    const main = document.createElement("span");
    main.className = "candidate-main";
    main.append(
      name,
      ...(summary.aiScore === null ? [] : [line("small", summary.aiScore, "candidate-ai")]),
      ...(summary.aiDetail === null ? [] : [line("small", summary.aiDetail)]),
      ...(summary.reason === null ? [] : [line("small", summary.reason, "candidate-reason")]),
    );
    const side = document.createElement("span");
    side.className = "candidate-side";
    side.append(
      ...(summary.searchShare === null ? [] : [searchShareBar(summary.searchShare)]),
      ...(summary.outcome === null ? [] : [line("small", summary.outcome)]),
      ...(summary.score === null ? [] : [line("small", summary.score, "candidate-score")]),
      ...(summary.solvency === null ? [] : [line("small", summary.solvency.text,
        summary.solvency.solvent ? null : "candidate-reason")]),
    );

    item.append(thumb, main, side);
    if (row.verification === null) item.disabled = true;
    else {
      item.addEventListener("click", () => onSelect(index));
      // A double click plays the row at once; its two clicks have already
      // selected it.
      if (onCommit !== null) item.addEventListener("dblclick", () => onCommit(index));
    }
    return item;
  }));
}

/* The share of the search's root draws a candidate received: how much of its
   thinking the AI spent there, drawn as a bar so the list can be read at a
   glance. */
function searchShareBar(share) {
  const wrap = document.createElement("span");
  wrap.className = "candidate-share";
  const bar = document.createElement("span");
  bar.className = "candidate-share-bar";
  bar.style.setProperty("--share", `${Math.max(0, Math.min(1, share)) * 100}%`);
  wrap.append(bar, line("small", `探索 ${(share * 100).toFixed(1)}%`));
  return wrap;
}

/** Marks whichever row the deck is currently holding as its proposal. */
export function markCandidateSelection(container, selected) {
  for (const item of container.children) {
    item.setAttribute("aria-pressed", String(Number(item.dataset.index) === selected));
  }
}

/* Ten rows of the visible field around the placement, at thumbnail scale: the
   placement is only readable against the stack it was proposed for, and the rest
   of the field is beside the list already. The board is the one before the lock,
   so a clearing candidate still shows the rows it fills rather than the rows it
   leaves behind. */
function renderCandidateThumbnail(container, board, move) {
  const cells = placementCells(move);
  const start = Math.max(0, Math.max(...cells.map(([, y]) => y)) - THUMBNAIL_ROWS + 2);
  const overlay = new Map();
  addOverlayPiece(overlay, cells.map(([x, y]) => [x, y - start]), move.location.type, false);
  // A thumbnail sits inside the row's own button, whose content model admits
  // phrasing content only, so its cells are spans rather than divs.
  renderMatchField(container, board.slice(start, start + THUMBNAIL_ROWS), [], overlay,
    { cellElement: "span", rows: THUMBNAIL_ROWS });
}

function line(tag, text, className = null) {
  const node = document.createElement(tag);
  if (className !== null) node.className = className;
  node.textContent = text;
  return node;
}
