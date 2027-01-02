/**
 * A fumen (テト譜) as a list of pages.
 *
 * Ported from `fumen-mobile-fork` (`src/lib/fumen/fumen.ts`, `action.ts`, `field.ts`, `values.ts`, `quiz.ts` and the
 * page-by-page reading of a quiz in `src/lib/pages.ts`; MIT). Reading only. The pages of
 * fixtures/gui/fumen-pages-v1.json were written by the fork's own code; tests-js/fumen-decode.test.mjs holds this module to them.
 *
 * Pure functions only: this module is also served to the browser.
 */

export const MAX_FUMEN_TEXT_LENGTH = 200_000;
export const MAX_FUMEN_PAGES = 2_000;
export const FUMEN_FIELD_ROWS = 23;

const WIDTH = 10;
const PLAY_CELLS = WIDTH * FUMEN_FIELD_ROWS;
const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const COMMENT_BASE = 96;
/** By the fumen's own piece number; 8 is a grey block. */
const PIECES = Object.freeze([null, "I", "L", "O", "Z", "T", "J", "S", "G"]);
const REVERSE = 0, RIGHT = 1, SPAWN = 2, LEFT = 3;
const BLOCKS = Object.freeze({
  I: [[0, 0], [-1, 0], [1, 0], [2, 0]],
  T: [[0, 0], [-1, 0], [1, 0], [0, 1]],
  O: [[0, 0], [1, 0], [0, 1], [1, 1]],
  L: [[0, 0], [-1, 0], [1, 0], [1, 1]],
  J: [[0, 0], [-1, 0], [1, 0], [-1, 1]],
  S: [[0, 0], [-1, 0], [0, 1], [1, 1]],
  Z: [[0, 0], [1, 0], [0, 1], [-1, 1]],
});
/** Where a fumen counts a piece from another cell than BLOCKS does, by piece and rotation. */
const ORIGIN_SHIFT = Object.freeze({
  [`O${LEFT}`]: [1, -1], [`O${REVERSE}`]: [1, 0], [`O${SPAWN}`]: [0, -1], [`I${REVERSE}`]: [1, 0], [`I${LEFT}`]: [0, -1],
  [`S${SPAWN}`]: [0, -1], [`S${RIGHT}`]: [-1, 0], [`Z${SPAWN}`]: [0, -1], [`Z${LEFT}`]: [1, 0],
});
const SHORT_URL = /^https?:\/\/(?:www\.)?(?:tinyurl\.com|bit\.ly|t\.co|is\.gd|x\.gd|goo\.gl)\//i;

/** `code` is "not-a-fumen", "short-url" or "too-large". */
export class FumenError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FumenError";
    this.code = code;
  }
}

/**
 * The pages of a pasted text: a `v115@…` or `v110@…` (`d`, `m` and `v` alike), or a URL that carries one. Each page is
 * `{ board, piece, quiz, b2b, combo }`: the 23 rows before the page's own piece (bottom row first; a piece name, "G" or null),
 * that piece's name or null, what its comment says of HOLD, the current piece and NEXT (null without a `#Q=`), and the chain
 * counters its comment names (0 without).
 */
export function decodeFumen(text) {
  const { data, rows } = fumenData(text);
  const values = digits(data);
  const pages = [];
  // `cells` is the playing field from the bottom row up, `sent` the row below it that a rise pushes in.
  let cells = new Array(PLAY_CELLS).fill(0), sent = new Array(WIDTH).fill(0);
  let repeats = 0;
  // The quiz after the last placement, and as a page starts with it. Worked out once for each change, not for each page: a comment can
  // hold hundreds of quizzes that are used up.
  let queue = null, shown = null;
  const goOnWith = (next) => { queue = next; shown = next === null ? null : settled(next); };
  while (!values.done()) {
    if (pages.length >= MAX_FUMEN_PAGES) throw new FumenError("too-large", `a fumen of more than ${MAX_FUMEN_PAGES} pages`);
    if (repeats > 0) repeats -= 1;
    else if (!readField(values, rows, cells, sent)) repeats = values.take(1);
    const action = readAction(values.take(3), rows);
    let chain = { b2b: 0, combo: 0 };
    if (action.comment) {
      const comment = readComment(values);
      goOnWith(commentQueue(comment));
      chain = commentChain(comment);
    }
    pages.push({
      board: Array.from({ length: FUMEN_FIELD_ROWS }, (_, y) => Array.from({ length: WIDTH }, (_, x) => PIECES[cells[y * WIDTH + x]] ?? null)),
      piece: action.piece,
      quiz: shown === null ? null : { hold: shown.hold, current: shown.current, next: [...shown.next] },
      ...chain,
    });
    if (!action.lock) continue;
    if (shown !== null) goOnWith(action.piece === null ? shown : played(queue, action.piece) ?? shown);
    if (action.piece !== null) for (const [x, y] of action.cells) if (y * WIDTH + x >= 0) cells[y * WIDTH + x] = PIECES.indexOf(action.piece);
    cells = withoutFullRows(cells);
    if (action.rise) {
      cells = [...sent, ...cells].slice(0, PLAY_CELLS);
      sent = new Array(WIDTH).fill(0);
    }
    if (action.mirror) cells = cells.map((_, index) => cells[index - index % WIDTH + WIDTH - 1 - index % WIDTH] ?? 0);
  }
  if (pages.length === 0) throw new FumenError("not-a-fumen", "a fumen without a page");
  return pages;
}

function fumenData(text) {
  if (typeof text !== "string" || text.length > MAX_FUMEN_TEXT_LENGTH) throw new FumenError("too-large", "the text is too long for a fumen");
  let source = text.trim();
  // A shared URL has the parameter encoded (`v115%40…`).
  if (source.includes("%")) try { source = decodeURIComponent(source); } catch { /* not an encoded URL: read as it is */ }
  const found = /[vmd]11([05])@([A-Za-z0-9+/?\s]*)/i.exec(source);
  if (found === null) throw new FumenError(SHORT_URL.test(source) ? "short-url" : "not-a-fumen", "no fumen data in the text");
  return { data: found[2].replace(/[?\s]+/g, ""), rows: found[1] === "5" ? 23 : 21 };
}

function digits(data) {
  let at = 0;
  return {
    done: () => at >= data.length,
    take(count) {
      let value = 0;
      for (let index = 0; index < count; index += 1, at += 1) {
        if (at >= data.length) throw new FumenError("not-a-fumen", "the fumen ends in the middle of a page");
        value += DIGITS.indexOf(data[at]) * 64 ** index;
      }
      return value;
    },
  };
}

/** Adds the page's differences to the field. False when it says that nothing changed, which a repeat count follows. */
function readField(values, rows, cells, sent) {
  const total = (rows + 1) * WIDTH;
  let changed = true;
  for (let index = 0; index < total;) {
    const value = values.take(2), difference = Math.floor(value / total) - 8, run = value % total;
    if (difference === 0 && run === total - 1) changed = false;
    for (let step = 0; step <= run; step += 1, index += 1) {
      if (index >= total) throw new FumenError("not-a-fumen", "a field of the fumen is longer than it can be");
      const x = index % WIDTH, y = rows - Math.floor(index / WIDTH) - 1;
      if (y >= 0) cells[y * WIDTH + x] += difference;
      else sent[x] += difference;
    }
  }
  return changed;
}

function readAction(value, rows) {
  const positions = (rows + 1) * WIDTH;
  let rest = value;
  const next = (size) => { const part = rest % size; rest = Math.floor(rest / size); return part; };
  const piece = PIECES[next(8)], rotation = next(4), position = next(positions);
  const rise = next(2) === 1, mirror = next(2) === 1;
  next(2); // whether the page is shown in the guideline colours
  const comment = next(2) === 1, lock = next(2) === 0;
  const [shiftX, shiftY] = ORIGIN_SHIFT[`${piece}${rotation}`] ?? [0, 0];
  const originX = position % WIDTH + shiftX, originY = rows - Math.floor(position / WIDTH) - 1 + shiftY;
  const turn = { [SPAWN]: (x, y) => [x, y], [RIGHT]: (x, y) => [y, -x], [REVERSE]: (x, y) => [-x, -y], [LEFT]: (x, y) => [-y, x] }[rotation];
  return { piece, rise, mirror, comment, lock,
    cells: piece === null ? [] : BLOCKS[piece].map(([x, y]) => turn(x, y)).map(([x, y]) => [x + originX, y + originY]) };
}

function readComment(values) {
  const length = values.take(2);
  let text = "";
  for (let read = 0; read < length; read += 4) {
    let value = values.take(5);
    for (let index = 0; index < 4; index += 1, value = Math.floor(value / COMMENT_BASE)) text += String.fromCharCode(32 + value % COMMENT_BASE);
  }
  return decodeEscapes(text.slice(0, length));
}

/** What the old `escape()` wrote: %XX and %uXXXX. */
function decodeEscapes(text) {
  return text.replace(/%u([0-9a-f]{4})|%([0-9a-f]{2})/gi, (_, wide, narrow) => String.fromCharCode(Number.parseInt(wide ?? narrow, 16)));
}

function withoutFullRows(cells) {
  const kept = [];
  for (let start = 0; start < cells.length; start += WIDTH) {
    const row = Array.from({ length: WIDTH }, (_, x) => cells[start + x] ?? 0);
    if (row.some((cell) => cell === 0)) kept.push(...row);
  }
  while (kept.length < cells.length) kept.push(0);
  return kept;
}

// --- `#Q=[HOLD](current)NEXT;what follows` --------------------------------------------------------------------------------------

/** A comment is a quiz by itself, or after the fork's own notes: `b2b=2 combo=1 | #Q=[T](I)OSZ`. */
function commentQueue(comment) {
  return readQuiz(comment.startsWith("#Q=") ? comment : comment.split(" | ").at(-1));
}

function commentChain(comment) {
  const counter = (name) => {
    const found = new RegExp(`(?:^|\\s)${name}=(true|\\d{1,6})(?=\\s|$)`).exec(comment.split("#Q=")[0]);
    return found === null ? 0 : found[1] === "true" ? 1 : Number(found[1]);
  };
  return { b2b: counter("b2b"), combo: counter("combo") };
}

function readQuiz(text) {
  const found = /^#Q=\[([TIOSZJL]?)\]\(([TIOSZJL]?)\)([TIOSZJL]*)(?:;(.*))?$/is.exec(text.replace(/\s+/g, ""));
  if (found === null) return null;
  const [hold, current, next] = [found[1], found[2], found[3]].map((part) => part.toUpperCase());
  return { hold: hold || null, current: current || null, next: [...next], after: found[4] ?? null };
}

/** The queue as a page starts with it: an empty current piece is filled from HOLD, else from NEXT, else by the next quiz. Null at the end. */
function settled(queue) {
  const { hold, current, next, after } = queue;
  if (current !== null) return { hold, current, next, after };
  if (hold !== null) return { hold: null, current: hold, next, after };
  if (next.length > 0) return { hold, current: next[0], next: next.slice(1), after };
  const following = after === null ? null : readQuiz(after);
  return following === null ? null : settled(following);
}

/** A quiz that is used up gives way to the one after its semicolon. */
function followed(queue) {
  const empty = queue.hold === null && queue.current === null && queue.next.length === 0;
  return empty ? (queue.after === null ? null : readQuiz(queue.after)) : queue;
}

/** The queue after `piece` was placed from it, or null when it cannot have come from it. */
function played(queue, piece) {
  const from = followed(queue);
  if (from === null) return null;
  const { hold, current, next, after } = from, [first = null, ...later] = next;
  if (piece === current) return { hold, current: first, next: later, after };
  if (piece === hold) return { hold: current, current: first, next: later, after };
  if (piece !== first || (hold !== null && current !== null)) return null;
  // The first of NEXT: with an empty HOLD the current piece goes there. Where NEXT ends with it the fork gives up, unless nothing follows.
  if (later.length === 0 && (after !== null || hold !== null)) return null;
  return { hold: hold ?? current, current: later[0] ?? null, next: later.slice(1), after };
}
