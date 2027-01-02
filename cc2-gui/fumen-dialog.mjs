/**
 * The dialog that takes a page of a fumen (テト譜) into SINGLE ANALYSIS.
 *
 * It reads the pasted text at once, shows a page's board and pieces, and hands that page's position over when the viewer takes it.
 * What they write over the page's own pieces belongs to that page alone.
 */

import { decodeFumen } from "/shared/fumen-decode.mjs";
import { VISIBLE_ROWS, renderMatchField } from "./field-render.mjs";
import { fumenPosition } from "./game.mjs";

const REFUSALS = Object.freeze({
  "not-a-fumen": "テト譜として読めません",
  "short-url": "短縮 URL は開けません。元の URL を貼ってください",
  "too-large": "テト譜が大きすぎます",
  "invalid-piece": "ミノは I O T L J S Z で入力します",
  "spawn-blocked": "ミノの出現位置が埋まっています",
});

/** Wires the dialog; `onTake` gets `{ page, pages, position }`, `page` counted from 1. The result shows the dialog as it was left. */
export function initFumenDialog({ onTake }) {
  const element = (name) => document.getElementById(`fumen-${name}`);
  const dialog = element("dialog"), text = element("text"), take = element("take");
  const fields = { current: element("current"), hold: element("hold"), next: element("next") };
  let pages = null, index = 0, typed = null, position = null;

  function read() {
    pages = null;
    let reason = "";
    if (text.value.trim() !== "") {
      try {
        pages = decodeFumen(text.value);
      } catch (error) {
        reason = error?.code ?? "not-a-fumen";
      }
    }
    showPage(0, reason);
  }

  function showPage(next, reason = "") {
    index = next;
    typed = null;
    if (pages !== null) {
      const { piece, quiz } = pages[index];
      fields.current.value = quiz === null ? piece ?? "" : quiz.current;
      fields.hold.value = quiz?.hold ?? "";
      fields.next.value = quiz?.next.join("") ?? "";
    }
    render(reason);
  }

  function render(reason = "") {
    element("body").hidden = pages === null;
    position = null;
    if (pages !== null) {
      const made = fumenPosition(pages[index], typed);
      position = made.position ?? null;
      reason = made.reason;
      const board = position?.board ?? pages[index].board;
      renderMatchField(element("preview"), board, [], null, { rows: VISIBLE_ROWS });
      element("pager").hidden = pages.length === 1;
      element("page").textContent = `${index + 1} / ${pages.length}`;
      element("previous").disabled = index === 0;
      element("following").disabled = index === pages.length - 1;
    }
    element("error").textContent = REFUSALS[reason] ?? "";
    take.disabled = position === null;
  }

  text.addEventListener("input", read);
  element("previous").addEventListener("click", () => showPage(index - 1));
  element("following").addEventListener("click", () => showPage(index + 1));
  for (const field of Object.values(fields)) {
    field.addEventListener("input", () => {
      typed = Object.fromEntries(Object.entries(fields).map(([name, { value }]) => [name, value]));
      render();
    });
    // Enter in a one-line field would press the form's first button, which closes the dialog.
    field.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      if (!take.disabled) take.click();
    });
  }
  // Not on "close": a busy page delivers that event up to half a second after the press.
  element("form").addEventListener("submit", (event) => {
    if (event.submitter === take && position !== null) onTake({ page: index + 1, pages: pages.length, position });
  });

  return () => {
    dialog.showModal();
    text.select();
  };
}
