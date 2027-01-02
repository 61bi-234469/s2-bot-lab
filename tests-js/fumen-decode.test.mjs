import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { FumenError, MAX_FUMEN_PAGES, MAX_FUMEN_TEXT_LENGTH, decodeFumen } from "../src-js/fumen-decode.mjs";

// Written by the code of fumen-mobile-fork itself (scripts/build-fumen-fixture.mjs), not by the module under test.
const { source, cases } = JSON.parse(readFileSync(new URL("../fixtures/gui/fumen-pages-v1.json", import.meta.url), "utf8"));
const byName = (name) => cases.find((entry) => entry.name === name);

function comparable({ board, piece, quiz, b2b, combo }) {
  assert.equal(board.length, 23);
  const rows = board.map((row) => row.map((cell) => cell ?? "_").join(""));
  while (rows.at(-1) === "_".repeat(10)) rows.pop();
  return { rows, piece, quiz: quiz === null ? null : `#Q=[${quiz.hold ?? ""}](${quiz.current ?? ""})${quiz.next.join("")}`, b2b, combo };
}

test("every page reads as the fork reads it", () => {
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  assert.ok(cases.length >= 20, "a fixture that was cut short would pass for nothing");
  for (const { name, data, pages } of cases) assert.deepEqual(decodeFumen(data).map(comparable), pages, name);
  // The cases are about what they say: a fixture of empty pages would agree too.
  const pagesOf = cases.flatMap(({ pages }) => pages);
  assert.ok(pagesOf.filter(({ quiz }) => quiz !== null).length >= 15);
  assert.ok(pagesOf.filter(({ b2b, combo }) => b2b > 0 || combo > 0).length >= 3);
  assert.ok(cases.filter(({ data }) => data.startsWith("v110@")).length >= 2);
});

test("a fumen is found in a URL, in an encoded one and in text with line breaks", () => {
  const { data, pages } = byName("a quiz carried over pages");
  const broken = `${data.slice(0, 30)}\n  ${data.slice(30)}`;
  for (const text of [`https://fumen.zui.jp/?${data}`, `http://harddrop.com/fumen/?d${data.slice(1)}`, `m${data.slice(1)}`, `  ${broken}\n`,
    `https://knewjade.github.io/fumen-for-mobile/#?d=${encodeURIComponent(data)}&tree=0`, `見て → ${data}`]) {
    assert.deepEqual(decodeFumen(text).map(comparable), pages, text);
  }
});

test("a queue behind the fork's own notes goes on over pages without a comment, its counters do not", () => {
  // Written by the fork's encoder: I and then T (out of HOLD) are placed, and only the first page has a comment.
  const [first, second, third] = decodeFumen("v115@vhCRQY0AC8MTATWhRASI/MENUrTATGfRASozNBDoo2?AFLDmClcJSAVztSAVG88A4N88A52jFD1uBAAA");
  assert.deepEqual([first.quiz, first.b2b, first.combo], [{ hold: "T", current: "I", next: ["O", "S", "Z"] }, 2, 1]);
  assert.deepEqual([second.quiz, second.b2b, second.combo], [{ hold: "T", current: "O", next: ["S", "Z"] }, 0, 0]);
  assert.deepEqual([third.quiz, third.b2b, third.combo], [{ hold: "O", current: "S", next: ["Z"] }, 0, 0]);
});

test("what is no fumen is refused with a reason, and nothing else is thrown", () => {
  const reason = (text) => {
    try {
      decodeFumen(text);
      return null;
    } catch (error) {
      assert.ok(error instanceof FumenError, `${text.slice(0, 40)}: ${error}`);
      return error.code;
    }
  };
  for (const text of ["", "hello", "v115@", "v115@v", "v115@vh", "v115@zzzz", "https://example.com/", "v114@vhAAgH", "100%"]) assert.equal(reason(text), "not-a-fumen", text);
  assert.equal(reason("https://tinyurl.com/2abcdef"), "short-url");
  assert.equal(reason("v".repeat(MAX_FUMEN_TEXT_LENGTH + 1)), "too-large");
  const repeated = (pages) => `v115@${`vh/${"AgH".repeat(64)}`.repeat(Math.floor(pages / 64))}`;
  assert.equal(decodeFumen(repeated(1984)).length, 1984);
  assert.equal(reason(repeated(MAX_FUMEN_PAGES + 64)), "too-large");
  // Any cut of a real one is either read to a page or refused.
  const { data } = byName("a quiz carried over pages");
  for (let length = 5; length < data.length; length += 1) assert.ok([null, "not-a-fumen"].includes(reason(data.slice(0, length))));
});
