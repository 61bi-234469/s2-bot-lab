import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { preparePagesIndex } from "../src-js/pages-index.mjs";
import { THREADED_WASM_ARTIFACT, checkThreadedWasm } from "./build-wasm-threads.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const site = resolve(repo, "_site");
const forbidden = /^(?:node:|fs$|path$|crypto$|child_process$|util$|url$)/;
const shared = new Map([
  ["/shared/input-bot-contract.mjs", resolve(repo, "src-js/input-bot-contract.mjs")],
  ["/shared/bot-parameters.mjs", resolve(repo, "src-js/bot-parameters.mjs")],
  ["/shared/bot-match-options.mjs", resolve(repo, "src-js/bot-match-options.mjs")],
  ["/shared/stall-penalty-topout.mjs", resolve(repo, "src-js/stall-penalty-topout.mjs")],
  ["/shared/pieces.mjs", resolve(repo, "src-js/replay/pieces.mjs")],
  ["/shared/replay-garbage.mjs", resolve(repo, "src-js/replay/replay-garbage.mjs")],
  ["/shared/replay-timeline.mjs", resolve(repo, "src-js/replay/replay-timeline.mjs")],
  ["/shared/replay-analysis-position.mjs", resolve(repo, "src-js/replay/replay-analysis-position.mjs")],
  ["/shared/replay-ir-validation.mjs", resolve(repo, "src-js/replay/replay-ir-validation.mjs")],
  ["/shared/replay-opponent-screen.mjs", resolve(repo, "src-js/replay/replay-opponent-screen.mjs")],
]);

await mkdir(site, { recursive: true });
// The service worker earlier builds copied for MULTITHREAD; the output directory is reused, so drop a leftover copy.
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
    "globalThis.__CC2_SPIKE_VERSION__": JSON.stringify(spikeVersion), "globalThis.__CC2_SPIKE_WASM_SHA256__": JSON.stringify(spikeWasmSha256) },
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
const licenses = await readFile(resolve(repo, "THIRD_PARTY_LICENSES.md"), "utf8");
for (const packageName of nodeModulePackages) {
  if (!licenses.includes(packageName)) throw new Error(`missing third-party notice for bundled package ${packageName}`);
}
const index = await readFile(resolve(repo, "cc2-gui/index.html"), "utf8");
const stylesPath = resolve(repo, "cc2-gui/styles.css");
const styles = await readFile(stylesPath);
const stylesVersion = createHash("sha256").update(styles).digest("hex").slice(0, 12);
await writeFile(resolve(site, "index.html"), preparePagesIndex(index, appVersion, stylesVersion));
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
await writeFile(resolve(site, "THIRD_PARTY_LICENSES.txt"), `${licenses}\n\nBundled package inputs (generated):\n${[...nodeModulePackages].sort().map((name) => `- ${name}`).join("\n")}\n`);
await writeFile(resolve(site, "wasm-manifest.json"), `${JSON.stringify(wasm, null, 2)}\n`);
console.log(JSON.stringify({ site, nodeModulePackages: [...nodeModulePackages].sort(), wasm }));
