// Builds the static GUI for Pages.
//   node scripts/build-pages.mjs [--out=_site] [--nn-model=target/nn-browser/public/net.onnx] [--nn-runtime=node_modules/onnxruntime-web] [--nn-notices=target/nn-browser/public/ThirdPartyNotices.txt]
// The experimental network bot of SINGLE ANALYSIS is part of the site only when --nn-model is the network and --nn-runtime the
// version of onnxruntime-web named below.
// --out is written into, not replaced: other than _site it has to be new, empty, or marked by an earlier build as its output
// (OUTPUT_MARKER). It may not overlap what the build reads, and there may be no link in it.
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BACKENDS } from "../cc2-gui/nn-worker.mjs";
import { preparePagesIndex } from "../src-js/pages-index.mjs";
import { checkOutputDirectory } from "./assemble-site.mjs";
import { THREADED_WASM_ARTIFACT, checkThreadedWasm } from "./build-wasm-threads.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const option = (name, fallback) => resolve(process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? resolve(repo, fallback));
const site = option("out", "_site");
/** This script's own place in the repository, ignored by git. It needs no marker, so the files served from it are the site's alone. */
const OWN_PLACE = site === resolve(repo, "_site");
/** What says that any other directory is an output of this script: this file with this text. */
const OUTPUT_MARKER = ".s2-pages-build", OUTPUT_MARKER_TEXT = "This directory is an output of scripts/build-pages.mjs, which replaces files in it.\n";
/** The network of the experimental analysis bot, which is not in the repository: another file is never put into a site. */
const NN_MODEL = option("nn-model", "target/nn-browser/public/net.onnx");
const NN_MODEL_SHA256 = "cf2d61341cd5c76fb81f0111fb8620138f451f48047358ade855050303083ecf";
/** What computes it. Where package.json does not name it, it is a local part as well:
 *    npm install --no-save onnxruntime-web@1.31.1 */
const NN_RUNTIME = option("nn-runtime", "node_modules/onnxruntime-web");
/** The notices of the components built into its WebAssembly files: ThirdPartyNotices.txt of its source at tag v1.31.1, which
 *  the package does not carry. A site with those files carries this text beside them. */
const NN_NOTICES = option("nn-notices", "target/nn-browser/public/ThirdPartyNotices.txt");
const NN_NOTICES_SHA256 = "143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3";
const NN_RUNTIME_VERSION = "1.31.1";
const NN_RUNTIME_MANIFEST = resolve(NN_RUNTIME, "package.json");
const runtimeFile = (file) => resolve(NN_RUNTIME, "dist", file);
/** Its search, built from this repository. */
const NN_SEARCH = resolve(repo, "bot/s2-nn-search-wasm/target/wasm32-unknown-unknown/release/s2_nn_search_wasm.wasm");
/** The host takes no file above this size. */
const HOST_FILE_LIMIT = 25 * 1024 * 1024;
const forbidden = /^(?:node:|fs$|path$|crypto$|child_process$|util$|url$)/;
const shared = new Map([
  ["/shared/input-bot-contract.mjs", resolve(repo, "src-js/input-bot-contract.mjs")],
  ["/shared/bot-parameters.mjs", resolve(repo, "src-js/bot-parameters.mjs")],
  ["/shared/bot-match-options.mjs", resolve(repo, "src-js/bot-match-options.mjs")],
  ["/shared/fumen-decode.mjs", resolve(repo, "src-js/fumen-decode.mjs")],
  ["/shared/pieces.mjs", resolve(repo, "src-js/replay/pieces.mjs")],
  ["/shared/replay-garbage.mjs", resolve(repo, "src-js/replay/replay-garbage.mjs")],
  ["/shared/replay-timeline.mjs", resolve(repo, "src-js/replay/replay-timeline.mjs")],
  ["/shared/replay-analysis-position.mjs", resolve(repo, "src-js/replay/replay-analysis-position.mjs")],
  ["/shared/replay-ir-validation.mjs", resolve(repo, "src-js/replay/replay-ir-validation.mjs")],
  ["/shared/replay-opponent-screen.mjs", resolve(repo, "src-js/replay/replay-opponent-screen.mjs")],
]);

await checkOutput();
await mkdir(site, { recursive: true });
if (!OWN_PLACE) await writeFile(resolve(site, OUTPUT_MARKER), OUTPUT_MARKER_TEXT);
// The output directory is reused. The network bot's parts of an earlier build go before anything that can fail, so that no
// failed build leaves them behind (buildNnParts puts them back), and with them the service worker earlier builds copied for MULTITHREAD.
await rm(resolve(site, "nn"), { recursive: true, force: true });
await rm(resolve(site, "coi-sw.js"), { force: true });
const workerPath = resolve(site, "cc2-worker.bundle.js");
await build({
  entryPoints: [resolve(repo, "cc2-gui/cc2-worker.mjs")],
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: workerPath,
  minify: true,
  plugins: [{ name: "worker-browser-boundary", setup(buildApi) { buildApi.onResolve({ filter: /.*/ }, (args) => {
    if (args.path.replaceAll("\\", "/").endsWith("scripts/cs1.mjs")) {
      return { path: resolve(repo, "src-js/cs1-core.mjs") };
    }
    if (args.path === "node:crypto") return { path: resolve(repo, "src-js/browser-crypto-shim.mjs") };
    if (forbidden.test(args.path)) {
      throw new Error(`worker bundle cannot resolve Node dependency ${args.path} from ${args.importer}`);
    }
    return undefined;
  }); } }],
});
// Helper threads of the threaded WASM (used only when the page is cross-origin isolated).
const threadWorkerPath = resolve(site, "cc2-wasm-thread.bundle.js");
await build({
  entryPoints: [resolve(repo, "cc2-gui/cc2-wasm-thread.mjs")],
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: threadWorkerPath,
  minify: true,
});
// RG (EXPERIMENTAL)'s spike search workers (cc2-gui/spike-worker.mjs), started only when a side turns it on.
const spikeWorkerPath = resolve(site, "spike-worker.bundle.js");
await build({
  entryPoints: [resolve(repo, "cc2-gui/spike-worker.mjs")],
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: spikeWorkerPath,
  minify: true,
  plugins: [{ name: "spike-worker-browser-boundary", setup(buildApi) { buildApi.onResolve({ filter: /.*/ }, (args) => {
    if (forbidden.test(args.path)) throw new Error(`spike worker bundle cannot resolve Node dependency ${args.path} from ${args.importer}`);
    return undefined;
  }); } }],
});
const workerVersion = createHash("sha256").update(await readFile(workerPath)).update(await readFile(threadWorkerPath))
  .digest("hex").slice(0, 12);
// RG (EXPERIMENTAL) is versioned on its own, so the CC2 worker URLs do not change with it: the spike worker bundle and
// cc2_spike_wasm.wasm share one version, and the page checks the WASM against its digest before compiling it.
const spikeWasmBytes = await readFile(resolve(repo, "bot/cc2-spike-wasm/target/wasm32-unknown-unknown/release/cc2_spike_wasm.wasm"));
const spikeWasmSha256 = createHash("sha256").update(spikeWasmBytes).digest("hex");
const spikeVersion = createHash("sha256").update(await readFile(spikeWorkerPath)).update(spikeWasmBytes).digest("hex").slice(0, 12);
const licenses = await readFile(resolve(repo, "THIRD_PARTY_LICENSES.md"), "utf8");
const { assets: nnAssets, wasm: nnWasm } = await buildNnParts();
const appPath = resolve(site, "app.bundle.js");
const result = await build({
  entryPoints: [resolve(repo, "cc2-gui/static-entry.mjs")],
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: appPath,
  metafile: true,
  minify: true,
  define: { "globalThis.__CC2_WORKER_VERSION__": JSON.stringify(workerVersion),
    "globalThis.__CC2_SPIKE_VERSION__": JSON.stringify(spikeVersion), "globalThis.__CC2_SPIKE_WASM_SHA256__": JSON.stringify(spikeWasmSha256),
    "globalThis.__CC2_NN_ASSETS__": JSON.stringify(nnAssets) },
  plugins: [{
    name: "pages-browser-boundary",
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, (args) => {
        if (shared.has(args.path)) return { path: shared.get(args.path) };
        if (args.path.replaceAll("\\", "/").endsWith("scripts/cs1.mjs")) return { path: resolve(repo, "src-js/cs1-core.mjs") };
        if (args.path === "node:crypto") return { path: resolve(repo, "src-js/browser-crypto-shim.mjs") };
        if (forbidden.test(args.path)) {
          throw new Error(`browser bundle cannot resolve Node dependency ${args.path} from ${args.importer}`);
        }
        return undefined;
      });
    },
  }],
});
const appVersion = createHash("sha256").update(await readFile(appPath)).digest("hex").slice(0, 12);

const nodeModulePackages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const marker = "node_modules/";
  const index = input.lastIndexOf(marker);
  if (index < 0) continue;
  const rest = input.slice(index + marker.length).split("/");
  nodeModulePackages.add(rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]);
}
for (const packageName of nodeModulePackages) {
  if (!licenses.includes(packageName)) throw new Error(`missing third-party notice for bundled package ${packageName}`);
}
const index = await readFile(resolve(repo, "cc2-gui/index.html"), "utf8");
const stylesPath = resolve(repo, "cc2-gui/styles.css");
const styles = await readFile(stylesPath);
const stylesVersion = createHash("sha256").update(styles).digest("hex").slice(0, 12);
await cp(stylesPath, resolve(site, "styles.css"));
await cp(resolve(repo, "cc2-gui/og-image.png"), resolve(site, "og-image.png"));
await cp(resolve(repo, "cc2-gui/inlay-v1.wav"), resolve(site, "inlay-v1.wav"));
await cp(resolve(repo, "fixtures/tuning/cc2-s2-spin-value-aligned.json"), resolve(site, "cc2-s2-spin-value-aligned.json"));
await cp(resolve(repo, "fixtures/tuning/cc2-s2-spawn-integrity-substrate-v2.json"), resolve(site, "cc2-s2-spawn-integrity-substrate-v2.json"));
const wasmArtifacts = ["cold_clear_2_s2", "cold_clear_2_upstream", "cold_clear_2_chouhy", "cc2_spike_wasm"];
const wasm = [];
for (const name of wasmArtifacts) {
  const source = resolve(repo, "bot", name.replaceAll("_", "-"), "target/wasm32-unknown-unknown/release", `${name}.wasm`);
  const bytes = await readFile(source);
  const module = await WebAssembly.compile(bytes);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 0) throw new Error(`${name}.wasm has ${imports.length} imports`);
  await writeFile(resolve(site, `${name}.wasm`), bytes);
  wasm.push({ name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), imports: 0 });
}
// The threaded build (scripts/build-wasm-threads.mjs) is optional: without it, or without cross-origin isolation, the
// worker uses the import-free cold_clear_2_s2.wasm. Its imports are checked against the expected WASI set.
if (existsSync(THREADED_WASM_ARTIFACT)) {
  const threaded = await checkThreadedWasm();
  const bytes = await readFile(THREADED_WASM_ARTIFACT);
  await writeFile(resolve(site, "cold_clear_2_s2_threads.wasm"), bytes);
  wasm.push({ name: "cold_clear_2_s2_threads", bytes: bytes.length, sha256: threaded.sha256, imports: threaded.imports.length });
}
wasm.push(...nnWasm);
// The build as the text report of a match names it (cc2-gui/match-report.mjs). In the page and not in the bundle, whose digest is part of it.
const buildId = JSON.stringify({ app: appVersion, worker: workerVersion, nn: nnAssets?.version ?? null, wasm: Object.fromEntries(wasm.map(({ name, sha256 }) => [name, sha256])) });
const page = preparePagesIndex(index, appVersion, stylesVersion);
if (!page.includes("</head>")) throw new Error("Pages build id target is missing");
await writeFile(resolve(site, "index.html"), page.replace("</head>", `  <meta name="s2-build" content="${buildId.replaceAll('"', "&quot;")}">\n</head>`));
await writeFile(resolve(site, "THIRD_PARTY_LICENSES.txt"), `${licenses}\n\nBundled package inputs (generated):\n${[...nodeModulePackages].sort().map((name) => `- ${name}`).join("\n")}\n${nnAssets === null ? "" : "\nCopied package files (generated):\n- onnxruntime-web (nn/ort/); the notices of the components built into them are in nn/ort/ThirdPartyNotices.txt\n"}`);
await writeFile(resolve(site, "wasm-manifest.json"), `${JSON.stringify(wasm, null, 2)}\n`);
console.log(JSON.stringify({ site, nodeModulePackages: [...nodeModulePackages].sort(), wasm, nn: nnAssets }));

/** Ends the build, before it has written or deleted anything, when --out is no place for a site. */
async function checkOutput() {
  const sources = ["THIRD_PARTY_LICENSES.md", "bot", "cc2-gui", "fixtures", "node_modules", "rulesets", "scripts", "src-js"].map((path) => resolve(repo, path));
  // The network's files one by one as well: a link below the package can lead into the output, where they would be deleted.
  const files = Object.values(BACKENDS).flatMap(({ entry, mjs, wasm: binary }) => [entry, mjs, binary].map(runtimeFile));
  checkOutputDirectory(site, [...sources, NN_MODEL, NN_NOTICES, NN_SEARCH, NN_RUNTIME, NN_RUNTIME_MANIFEST, ...files]);
  if (!existsSync(site)) return;
  if (!(await stat(site)).isDirectory()) throw new Error(`${site} is not a directory`);
  if (!OWN_PLACE && (await readdir(site)).length > 0) {
    const marker = resolve(site, OUTPUT_MARKER);
    if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile() || await readFile(marker, "utf8") !== OUTPUT_MARKER_TEXT) {
      throw new Error(`${site} is not empty and is not marked as an earlier page build (${OUTPUT_MARKER}): name a new or empty directory`);
    }
  }
  // Written through, a link would change a file outside the site.
  // A file with a second name (a hard link) as well: its other name can lie outside the site.
  const link = (await readdir(site, { recursive: true, withFileTypes: true }))
    .find((entry) => entry.isSymbolicLink() || (entry.isFile() && lstatSync(join(entry.parentPath, entry.name)).nlink > 1));
  if (link !== undefined) throw new Error(`${join(link.parentPath, link.name)} is a link: the build writes no site through one`);
}

/**
 * The parts of the experimental network bot, all of them in nn/, which is empty here: its worker, the search WASM, the network,
 * and the files of onnxruntime-web as the package has them (its threads load their own file again, so a bundle would break
 * them). Without the network of NN_MODEL_SHA256 and onnxruntime-web of NN_RUNTIME_VERSION there are none, and the site and its
 * bots are those of a build that never had them. With both, any other part that is missing or wrong ends the build.
 */
async function buildNnParts() {
  const out = resolve(site, "nn");
  const network = existsSync(NN_MODEL) ? await readFile(NN_MODEL) : null, digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const { name, version, license } = existsSync(NN_RUNTIME_MANIFEST) ? JSON.parse(await readFile(NN_RUNTIME_MANIFEST, "utf8")) : {};
  const without = [];
  if (network === null) without.push(`${NN_MODEL} is missing`);
  else if (digest(network) !== NN_MODEL_SHA256) without.push(`${NN_MODEL} is not the network this build names`);
  if (name !== "onnxruntime-web" || version !== NN_RUNTIME_VERSION) {
    without.push(`${NN_RUNTIME} is ${version === undefined ? "missing" : `${name} ${version}`} (npm install --no-save onnxruntime-web@${NN_RUNTIME_VERSION})`);
  }
  const notices = existsSync(NN_NOTICES) ? await readFile(NN_NOTICES) : null;
  if (notices === null) without.push(`${NN_NOTICES} is missing`);
  else if (digest(notices) !== NN_NOTICES_SHA256) without.push(`${NN_NOTICES} is not the text this build names`);
  if (without.length > 0) {
    console.warn(`no experimental network bot in this site: ${without.join("; ")}`);
    return { assets: null, wasm: [] };
  }
  const files = new Map([["net.onnx", network], ["ort/ThirdPartyNotices.txt", notices]]), wasm = [];
  await build({ entryPoints: [resolve(repo, "cc2-gui/nn-worker.mjs")], bundle: true, platform: "browser", format: "esm", outfile: resolve(out, "nn-worker.bundle.js"), minify: true,
    plugins: [{ name: "nn-worker-browser-boundary", setup(buildApi) { buildApi.onResolve({ filter: /.*/ }, (args) => {
      if (forbidden.test(args.path)) throw new Error(`network worker bundle cannot resolve Node dependency ${args.path} from ${args.importer}`);
      return undefined;
    }); } }] });
  const worker = await readFile(resolve(out, "nn-worker.bundle.js"));
  const search = await readFile(NN_SEARCH);
  if (WebAssembly.Module.imports(await WebAssembly.compile(search)).length !== 0) throw new Error("s2_nn_search_wasm.wasm has imports");
  files.set("search.wasm", search);
  wasm.push({ name: "nn/search", bytes: search.length, sha256: digest(search), imports: 0 });

  // These files do not pass through the bundler, whose inputs the notices are otherwise checked against.
  const notice = licenses.replaceAll("\r\n", "\n").split("\n## ").find((section) => section.startsWith(`\`${name}\` ${version}\n`));
  if (license !== "MIT" || !["Copyright (c) Microsoft Corporation", "Permission is hereby granted", "THE SOFTWARE IS PROVIDED"].every((part) => notice?.includes(part))) {
    throw new Error(`missing third-party notice with the license text for copied package ${name} ${version}`);
  }
  const bytes = {};
  for (const [backend, { entry, mjs, wasm: binary }] of Object.entries(BACKENDS)) {
    for (const file of [entry, mjs, binary]) files.set(`ort/${file}`, await readFile(runtimeFile(file)));
    bytes[backend] = worker.length + ["net.onnx", "search.wasm", `ort/${entry}`, `ort/${mjs}`, `ort/${binary}`].reduce((sum, file) => sum + files.get(file).length, 0);
    const module = await WebAssembly.compile(files.get(`ort/${binary}`));
    wasm.push({ name: `nn/ort/${binary.replace(/\.wasm$/u, "")}`, bytes: files.get(`ort/${binary}`).length, sha256: digest(files.get(`ort/${binary}`)), imports: WebAssembly.Module.imports(module).length });
  }
  for (const [file, content] of [["nn-worker.bundle.js", worker], ...files]) {
    if (content.length > HOST_FILE_LIMIT) throw new Error(`nn/${file} has ${content.length} bytes, more than the host takes`);
  }
  const all = createHash("sha256").update(worker);
  for (const [file, content] of files) {
    all.update(file).update(content);
    await mkdir(dirname(resolve(out, file)), { recursive: true });
    await writeFile(resolve(out, file), content);
  }
  return { assets: { version: all.digest("hex").slice(0, 12), bytes }, wasm };
}
