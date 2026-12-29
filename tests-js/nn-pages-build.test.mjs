// The site build and the experimental network bot: its parts are in the site only with the network and the onnxruntime-web the
// build names, and a build without either leaves nothing of an earlier one in the output directory, which is used again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { BOT_ID } from "../src-js/nn-analysis-request.mjs";

const NETWORK = "target/nn-browser/public/net.onnx", RUNTIME = "node_modules/onnxruntime-web", NOTICES = "target/nn-browser/public/ThirdPartyNotices.txt", HOST_FILE_LIMIT = 26_214_400;
const wasm = (crate, name) => `bot/${crate}/target/wasm32-unknown-unknown/release/${name}.wasm`;
const missing = (files) => { const gone = files.filter((file) => !existsSync(file)); return gone.length > 0 && `not built or not here: ${gone.join(", ")}`; };
// Where package.json does not name onnxruntime-web, it is installed beside the locked packages.
const runtime = existsSync(`${RUNTIME}/package.json`) ? JSON.parse(readFileSync(`${RUNTIME}/package.json`, "utf8")).version : null;
const noRuntime = runtime !== "1.31.1" && `onnxruntime-web 1.31.1 is not here (${runtime ?? "none"}): npm install --no-save onnxruntime-web@1.31.1`;
const SITE_WASM = [wasm("cold-clear-2-s2", "cold_clear_2_s2"), wasm("cold-clear-2-upstream", "cold_clear_2_upstream"), wasm("cold-clear-2-chouhy", "cold_clear_2_chouhy"), wasm("cc2-spike-wasm", "cc2_spike_wasm")];
/** What says that a directory other than _site is an output of the build, and the text that has to be in it. */
const MARKER = ".s2-pages-build", MARKER_TEXT = "This directory is an output of scripts/build-pages.mjs, which replaces files in it.\n";
/** The site as it was before this bot, with the marker. The threaded WASM is optional in it. */
const SITE = [MARKER, "THIRD_PARTY_LICENSES.txt", "app.bundle.js", "cc2-s2-spawn-integrity-substrate-v2.json", "cc2-s2-spin-value-aligned.json", "cc2-wasm-thread.bundle.js", "cc2-worker.bundle.js",
  "cc2_spike_wasm.wasm", "cold_clear_2_chouhy.wasm", "cold_clear_2_s2.wasm", "cold_clear_2_s2_threads.wasm", "cold_clear_2_upstream.wasm", "index.html", "inlay-v1.wav", "og-image.png",
  "spike-worker.bundle.js", "styles.css", "wasm-manifest.json"];
const NN = ["net.onnx", "nn-worker.bundle.js", "ort/ThirdPartyNotices.txt", "ort/ort-wasm-simd-threaded.jspi.mjs", "ort/ort-wasm-simd-threaded.jspi.wasm", "ort/ort-wasm-simd-threaded.mjs", "ort/ort-wasm-simd-threaded.wasm",
  "ort/ort.jspi.min.mjs", "ort/ort.wasm.min.mjs", "search.wasm"].map((file) => `nn/${file}`);

const filesOf = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1).replaceAll("\\", "/")).sort();
const withoutThreads = (files) => files.filter((file) => file !== "cold_clear_2_s2_threads.wasm");
function build(out, { network, runtime, notices } = {}) {
  return spawnSync(process.execPath, ["scripts/build-pages.mjs", `--out=${out}`, ...(network === undefined ? [] : [`--nn-model=${network}`]), ...(runtime === undefined ? [] : [`--nn-runtime=${runtime}`]), ...(notices === undefined ? [] : [`--nn-notices=${notices}`])], { encoding: "utf8", windowsHide: true });
}
function built(out, parts) {
  const run = build(out, parts);
  assert.equal(run.status, 0, run.stderr);
  return { files: filesOf(out), said: run.stderr };
}
let loaded = 0;
/** The bots the built page itself lists: its bundle puts the transport in place before it looks for a document. */
async function listedBy(out) {
  const window = globalThis.window = { fetch: async () => { throw new Error("left the page"); }, addEventListener() {}, location: { href: "https://host.test/preview/" } };
  globalThis.Worker = class {};
  await assert.rejects(import(`${pathToFileURL(join(out, "app.bundle.js")).href}?${loaded += 1}`), /document is not defined/u);
  return (await (await window.fetch("/api/bots")).json()).bots;
}
/** A site without the bot: the files and the list are those of before, and nothing names the bot's files or download. */
async function assertWithout(out, { files, said }, reason) {
  assert.match(said, reason);
  assert.deepEqual(withoutThreads(files), withoutThreads(SITE));
  assert.equal(existsSync(join(out, "nn")), false);
  const bots = await listedBy(out);
  assert.equal(bots.length, 17);
  assert.equal(bots.at(-1).id, "human");
  assert.equal(bots.some((bot) => bot.id === BOT_ID || bot.analysisOnly === true), false);
  assert.doesNotMatch(readFileSync(join(out, "wasm-manifest.json"), "utf8"), /"nn\//u);
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "s2-nn-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the workflow downloads the network that the build names", () => {
  const [, named] = /NN_MODEL_SHA256 = "([0-9a-f]{64})"/u.exec(readFileSync("scripts/build-pages.mjs", "utf8"));
  assert.ok(readFileSync(".github/workflows/pages.yml", "utf8").includes(`echo "${named}  ${NETWORK}" | sha256sum --check --strict`));
});

test("a build without the network removes whatever an earlier one left of the bot", { skip: missing(SITE_WASM) }, async (t) => {
  const dir = directory(t), out = join(dir, "site");
  mkdirSync(join(out, "nn/ort"), { recursive: true });
  for (const file of ["nn/net.onnx", "nn/ort/old.wasm"]) writeFileSync(join(out, file), "old");
  writeFileSync(join(out, MARKER), MARKER_TEXT);
  await assertWithout(out, built(out, { network: join(dir, "none.onnx"), runtime: join(dir, "none") }), /none\.onnx is missing; .*none is missing \(npm install --no-save onnxruntime-web@1\.31\.1\)/u);
});

test("a build that fails at its first step has already removed the bot of the earlier one", (t) => {
  const dir = directory(t), out = join(dir, "site");
  mkdirSync(join(out, "nn"), { recursive: true });
  writeFileSync(join(out, "nn/net.onnx"), "old");
  writeFileSync(join(out, MARKER), MARKER_TEXT);
  // The first file the build writes cannot be written.
  mkdirSync(join(out, "cc2-worker.bundle.js"));
  const run = build(out, { network: join(dir, "none.onnx") });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /cc2-worker\.bundle\.js/u);
  assert.deepEqual(filesOf(out), [MARKER]);
});

test("an output that overlaps an input, is a link, or is another directory is refused with everything left as it is", (t) => {
  const dir = directory(t), put = (path) => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), "kept"); return join(dir, path); };
  const refused = (out, parts, reason) => {
    const before = filesOf(dir), run = build(out, parts);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, reason);
    assert.deepEqual(filesOf(dir), before);
  };
  const overlap = /may not contain one another/u, network = put("parent/nn/net.onnx");
  refused(join(dir, "parent"), { network }, overlap);
  // Also in an output of the build, and before the network is there.
  writeFileSync(put(`parent/${MARKER}`), MARKER_TEXT);
  refused(join(dir, "parent"), { network }, overlap);
  refused(join(dir, "parent"), { network: join(dir, "parent/nn/none.onnx") }, overlap);
  put("package/dist/x.wasm");
  refused(join(dir, "package/dist"), { runtime: join(dir, "package") }, overlap);
  refused(join(dir, "package/site"), { runtime: join(dir, "package") }, overlap);
  refused(dir, { runtime: join(dir, "package") }, overlap);
  // The same by another name.
  symlinkSync(join(dir, "parent"), join(dir, "link"), "junction");
  refused(join(dir, "link"), {}, /is a link/u);
  refused(join(dir, "link/nn"), { network }, overlap);
  put("other/nn/mine.txt");
  refused(join(dir, "other/nn/mine.txt"), {}, /is not a directory/u);
  // Only the marker itself, as the build writes it, makes a directory with files in it an output.
  const unmarked = /is not empty and is not marked as an earlier page build/u;
  refused(join(dir, "other"), {}, unmarked);
  writeFileSync(join(dir, "other/wasm-manifest.json"), `${JSON.stringify([{ name: "cold_clear_2_s2" }], null, 2)}\n`);
  refused(join(dir, "other"), {}, unmarked);
  for (const text of ["", MARKER_TEXT.trimEnd(), `${MARKER_TEXT}more\n`]) {
    writeFileSync(join(dir, "other", MARKER), text);
    refused(join(dir, "other"), {}, unmarked);
  }
  rmSync(join(dir, "other", MARKER));
  mkdirSync(join(dir, "other", MARKER));
  refused(join(dir, "other"), {}, unmarked);
});

/** Why this PC cannot make a link of this kind, or false. */
function noLink(type) {
  const dir = mkdtempSync(join(tmpdir(), "s2-nn-link-"));
  try {
    if (type === "file") writeFileSync(join(dir, "to"), ""); else mkdirSync(join(dir, "to"));
    symlinkSync(join(dir, "to"), join(dir, "from"), type);
    return false;
  } catch (error) { return `this PC makes no link of the kind ${type} (${error.code})`; } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** An output of an earlier build in `dir`, with what a build must leave alone when it is refused. */
function earlier(dir) {
  const out = join(dir, "site");
  mkdirSync(join(out, "nn/ort"), { recursive: true });
  writeFileSync(join(out, MARKER), MARKER_TEXT);
  for (const file of ["nn/ort/ort.wasm.min.mjs", "coi-sw.js"]) writeFileSync(join(out, file), "kept");
  return out;
}
const assertRefused = (dir, out, parts, reason) => {
  const contents = () => filesOf(dir).map((file) => [file, readFileSync(join(dir, file), "utf8")]), before = contents(), run = build(out, parts);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, reason);
  assert.deepEqual(contents(), before);
};
test("an onnxruntime-web whose dist or package leads into the output is refused before anything is deleted", { skip: noLink("junction") }, (t) => {
  const dir = directory(t), out = earlier(dir), runtime = join(dir, "package");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "onnxruntime-web", version: "1.31.1", license: "MIT" }));
  symlinkSync(join(out, "nn/ort"), join(runtime, "dist"), "junction");
  assertRefused(dir, out, { runtime }, /ort[^\n]* may not contain one another/u);
  writeFileSync(join(out, "nn/package.json"), "{}");
  symlinkSync(join(out, "nn"), join(dir, "linked"), "junction");
  assertRefused(dir, out, { runtime: join(dir, "linked") }, /may not contain one another/u);
});
test("a directory in the output that is a link is not written through", { skip: noLink("junction") }, (t) => {
  for (const linked of ["nn", "nn/ort", "cc2-worker.bundle.js"]) {
    const dir = directory(t), out = earlier(dir), elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "net.onnx"), "kept");
    rmSync(join(out, linked), { recursive: true, force: true });
    symlinkSync(elsewhere, join(out, linked), "junction");
    assertRefused(dir, out, {}, /is a link: the build writes no site through one/u);
  }
});
test("a file in the output that is a link is not written through, and a linked marker marks nothing", { skip: noLink("file") }, (t) => {
  const dir = directory(t), out = earlier(dir), elsewhere = join(dir, "elsewhere.html");
  writeFileSync(elsewhere, MARKER_TEXT);
  symlinkSync(elsewhere, join(out, "index.html"), "file");
  assertRefused(dir, out, {}, /index\.html is a link: the build writes no site through one/u);
  rmSync(join(out, "index.html"));
  rmSync(join(out, MARKER));
  symlinkSync(elsewhere, join(out, MARKER), "file");
  assertRefused(dir, out, {}, /is not marked as an earlier page build/u);
});
test("a file in the output with a second name outside it is not written through", (t) => {
  for (const linked of ["index.html", MARKER]) {
    const dir = directory(t), out = earlier(dir), elsewhere = join(dir, "elsewhere.txt");
    writeFileSync(elsewhere, MARKER_TEXT);
    rmSync(join(out, linked), { force: true });
    linkSync(elsewhere, join(out, linked));
    assertRefused(dir, out, {}, /is a link: the build writes no site through one/u);
    assert.equal(readFileSync(elsewhere, "utf8"), MARKER_TEXT);
  }
});

const PARTS = [...SITE_WASM, NETWORK, NOTICES, wasm("s2-nn-search-wasm", "s2_nn_search_wasm")];
test("after a site with the bot, one without the network, onnxruntime-web, or with another of either has nothing of it", { skip: [missing(PARTS), noRuntime].filter(Boolean).join("; ") || false }, async (t) => {
  const dir = directory(t), out = join(dir, "site"), other = join(dir, "other.onnx"), older = join(dir, "older"), bytes = readFileSync(NETWORK);
  bytes[bytes.length >> 1] ^= 1;
  writeFileSync(other, bytes);
  // The files of the right version under another number: the number alone keeps them out.
  cpSync(RUNTIME, older, { recursive: true });
  writeFileSync(join(older, "package.json"), readFileSync(join(RUNTIME, "package.json"), "utf8").replace('"version": "1.31.1"', '"version": "1.31.0"'));
  const assertWith = async ({ files, said }) => {
    assert.equal(said, "");
    assert.deepEqual(withoutThreads(files), withoutThreads([...SITE, ...NN]).sort());
    for (const file of files) assert.ok(statSync(join(out, file)).size <= HOST_FILE_LIMIT, `${file} is more than the host takes`);
    const bots = await listedBy(out);
    assert.equal(bots.length, 18);
    assert.deepEqual([bots.at(-1).id, bots.at(-1).analysisOnly, bots.at(-1).available], [BOT_ID, true, true]);
    assert.match(bots.at(-1).summary, /約 39〜43 MB/u);
    // onnxruntime-web is there as its package has it, with its license and the notices of what is built into it.
    for (const file of NN.filter((name) => name.startsWith("nn/ort/"))) {
      assert.deepEqual(readFileSync(join(out, file)), readFileSync(file.endsWith("ThirdPartyNotices.txt") ? NOTICES : join(RUNTIME, "dist", file.slice(7))), file);
    }
    assert.match(readFileSync(join(out, "THIRD_PARTY_LICENSES.txt"), "utf8"), /nn\/ort\/ThirdPartyNotices\.txt/u);
    assert.match(readFileSync(join(out, "THIRD_PARTY_LICENSES.txt"), "utf8"), /`onnxruntime-web` 1\.31\.1[\s\S]*Copyright \(c\) Microsoft Corporation[\s\S]*Permission is hereby granted/u);
  };
  for (const [parts, reason] of [[{ network: join(dir, "none.onnx") }, /none\.onnx is missing\n/u], [{ network: other }, /other\.onnx is not the network this build names\n/u],
    [{ runtime: join(dir, "none") }, /site: \S*none is missing \(npm install/u], [{ runtime: older }, /site: \S*older is onnxruntime-web 1\.31\.0 \(npm install/u],
    [{ notices: join(dir, "none.txt") }, /none\.txt is missing\n/u], [{ notices: other }, /other\.onnx is not the text this build names\n/u]]) {
    await assertWith(built(out));
    await assertWithout(out, built(out, parts), reason);
  }
  // A first build that fails halfway has marked its output, which the next one may therefore use.
  const fresh = join(dir, "fresh"), broken = join(dir, "broken");
  mkdirSync(broken);
  cpSync(join(RUNTIME, "package.json"), join(broken, "package.json"));
  const run = build(fresh, { runtime: broken });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /ENOENT[^\n]*broken/u);
  assert.equal(filesOf(fresh).includes("index.html"), false);
  assert.deepEqual(withoutThreads(built(fresh).files), withoutThreads([...SITE, ...NN]).sort());
});
