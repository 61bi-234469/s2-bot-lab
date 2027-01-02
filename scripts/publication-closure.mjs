import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const toolingRepo = resolve(scriptDir, "..");
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.slice(2).split("=");
  return [key, rest.join("=")];
}));
const repo = resolve(args.get("repo") ?? toolingRepo);
const print0 = args.has("print0");
const defaultAuditDir = resolve(dirname(repo), `${basename(repo)}-release-audit`);
const out = resolve(args.get("out") ?? join(defaultAuditDir, "publication-manifest.json"));

const entryPoints = [
  "scripts/cc2-gui-server.mjs",
  "cc2-gui/app.mjs",
  "cc2-gui/static-host.mjs",
  "cc2-gui/static-entry.mjs",
  "cc2-gui/cc2-worker.mjs",
  "src-js/cc2-wasm-engine.mjs",
  // Started by native-input-runtime.mjs through `new Worker(new URL(...))`,
  // which the import scan does not follow.
  "src-js/input-resolution-worker.mjs",
  // Started by cc2-wasm-worker-session.mjs the same way.
  "src-js/cc2-wasm-session-worker.mjs",
  // Helper threads of the threaded WASM: bundled by build-pages.mjs and started by cc2-worker.mjs.
  "cc2-gui/cc2-wasm-thread.mjs",
  // RG (EXPERIMENTAL): the spike worker the server's pool starts by URL (scripts/rg-wasm/node-spike-pool.mjs);
  // the page's spike worker (cc2-gui/spike-worker.mjs) is bundled by build-pages.mjs.
  "scripts/rg-wasm/node-spike-worker.mjs",
  "cc2-gui/spike-worker.mjs",
  // The experimental network bot of SINGLE ANALYSIS: its worker is bundled by build-pages.mjs and started by URL.
  "cc2-gui/nn-worker.mjs",
  // The positions on which the tests check what that bot may know.
  "scripts/nn-analysis-cases.mjs",
  // Timing-free F14 response comparison shared by the champion WASM tests.
  "scripts/f14-response-comparator.mjs",
  // Shared by the GUI match tests: a fake core answer, and a 1P player that uses the page's own functions.
  "tests-js/helpers/fake-f14-decision.mjs",
  "tests-js/helpers/human-match-player.mjs",
  // The threaded WASM with a job that traps, for the test of what the page does then.
  "tests-js/helpers/trapping-wasm.mjs",
  // Search states whose answers by the original Raw CC2 and chouhy are stored (the fixture below).
  "tests-js/helpers/answering-runtime.mjs",
  "tests-js/helpers/upstream-spawn-positions.mjs",
  "scripts/cs1.mjs",
  "scripts/wasm-engine.mjs",
  "scripts/build-pages.mjs",
  // Assembles the hosted site and its `_headers` (Pages workflow, wrangler.jsonc).
  "scripts/assemble-site.mjs",
  "scripts/build-pages-redirect.mjs",
  "scripts/publication-closure.mjs",
  "scripts/serve-site.mjs",
  "src-js/browser-crypto-shim.mjs",
  "scripts/benchmark-search.mjs",
  "scripts/stop-port.mjs",
];
const sharedBrowserModules = [
  "src-js/input-bot-contract.mjs",
  "src-js/bot-parameters.mjs",
  "src-js/bot-match-options.mjs",
  "src-js/fumen-decode.mjs",
  "src-js/replay/pieces.mjs",
  "src-js/replay/replay-garbage.mjs",
  "src-js/replay/replay-timeline.mjs",
  "src-js/replay/replay-analysis-position.mjs",
  "src-js/replay/replay-ir-validation.mjs",
  "src-js/replay/replay-opponent-screen.mjs",
  "src-js/opponent-screen-observation.mjs",
  // The text report of a match and the network bot's notices, modules of the page itself that app.mjs imports.
  "cc2-gui/match-report.mjs",
  "cc2-gui/evaluation-graph.mjs",
  // The dialogs that open a fumen in SINGLE ANALYSIS (the fumens it is tested with are below) and start a match from a replay.
  "cc2-gui/fumen-dialog.mjs",
  "cc2-gui/scene-dialog.mjs",
  "cc2-gui/nn-notice.mjs",
];
const fixedAssets = [
  ".gitattributes",
  ".gitignore",
  ".github/workflows/pages.yml",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "Cargo.lock",
  "Cargo.toml",
  "LICENSE",
  "README.md",
  "THIRD_PARTY_LICENSES.md",
  "fixtures/benchmark/search-v1.json",
  "fixtures/gui/fumen-pages-v1.json",
  "fixtures/tuning/cc2-s2-initial-weight-grid.json",
  // The network bot's search: what bot/s2-nn-search-wasm includes of the self-play crate, by name and nothing more of it.
  "bot/s2-nn-selfplay/src/convert.rs",
  "bot/s2-nn-selfplay/src/env.rs",
  "bot/s2-nn-selfplay/src/kicks.rs",
  "bot/s2-nn-selfplay/src/moves.rs",
  "bot/s2-nn-selfplay/src/search.rs",
  "bot/s2-nn-selfplay/src/trace.rs",
  "bot/s2-nn-selfplay/src/view.rs",
  // Compiled into the F14 core (`include_str!` in f14_compat/transport.rs).
  "fixtures/tuning/cc2-s2-r3-core-allspin-v1-candidate.json",
  "fixtures/tuning/cc2-s2-s1a-mini-spin-single-06.json",
  // Read by the bot crate's own tests (include_str! or a fixed path), so the
  // published crate's test targets build and run.
  "fixtures/tuning/cc2-s2-a0-amount-top-out-cost.json",
  "fixtures/tuning/cc2-s2-post-r3-s2-b2b-surge-search-state-candidate.json",
  "fixtures/tuning/cc2-s2-post-r3-s3-incoming-cancel-state-only-r3-base.json",
  "fixtures/diagnostics/cc2-s2-f14-amount-only-native-compat-p2-ranking.json",
  "fixtures/diagnostics/cc2-s2-f14-amount-only-native-compat-p3.json",
  "fixtures/diagnostics/cc2-s2-f14-amount-only-native-compat-p4.json",
  "fixtures/diagnostics/cc2-s2-f14-amount-only-native-compat-p5.json",
  "fixtures/diagnostics/cc2-s2-native-transition-cases.json",
  "fixtures/diagnostics/f14-core-allspin-rescue-request.json",
  "fixtures/diagnostics/f14-public-rescue.json",
  "fixtures/diagnostics/f14-public-search-rescue-request.json",
  "fixtures/diagnostics/upstream-original-entry.json",
  "fixtures/tuning/cc2-s2-spin-value-aligned.json",
  "fixtures/tuning/cc2-s2-spawn-integrity-substrate-v2.json",
  "package-lock.json",
  "package.json",
  "rulesets/tetrio-s2-v19-beta-1-5-0-observed.json",
  "rust-toolchain.toml",
  // The hosted GUI's Cloudflare Worker (assets only), deployed by the Pages workflow.
  "wrangler.jsonc",
  // Served as it is at the site root by scripts/assemble-site.mjs (Google Search Console ownership check).
  "site-root/google47229da306c3f676.html",
  "third_party/fumen-mobile-fork/LICENSE.md",
  "third_party/triangle/LICENSE.md",
];
const allowedTrees = [
  "bot/cold-clear-2-s2/",
  "bot/cold-clear-2-upstream/",
  "bot/cold-clear-2-chouhy/",
  // The spike-stress WASM of RG (EXPERIMENTAL), built by the Pages workflow.
  "bot/cc2-spike-wasm/",
  // The search WASM of the experimental network bot.
  "bot/s2-nn-search-wasm/",
  "bot/instant-wasm-safe/",
  // parking_lot_core with a WASI thread parker, patched in by scripts/build-wasm-threads.mjs.
  "bot/parking-lot-core-wasi/",
  "bot/puffin-noop/",
  "cc2-gui/",
  "fixtures/cross-runtime/",
  "fixtures/golden/",
  "fixtures/input-execution/",
  "schema/",
  "src/",
  "tests/",
];
const excludedPublicTests = new Set([
  // This test consumes an arena fixture; arena evidence is private-only.
  "tests-js/proposal-outcome.test.mjs",
  // This test plays the keys of a saved match, which is private-only.
  "tests-js/input-network-delay.test.mjs",
  // This test holds the starts from a replay to recorded matches, which are private-only.
  "tests-js/match-start-position-recordings.test.mjs",
]);
const forbiddenPath = /^(?:AGENTS\.local\.md|CLAUDE\.md|docs\/|skills\/|\.claude\/|一時的\/|target\/|node_modules\/|research\/|third_party\/reference-clones\/|third_party\/mochbot-fusion\/|fixtures\/arena\/|fixtures\/compare\/|fixtures\/evidence\/)/i;
const forbiddenText = /fusion|LOCALAPPDATA|C:\\Users\\|C:\/Users\/|\/Users\/[^/]+\/|\/home\/[^/]+\/|AppData|OneDrive|docs\/|skills\/|一時的/i;
const textAuditExclusions = new Set(["scripts/publication-closure.mjs"]);
const importPattern = /(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;

function git(cwd, ...gitArgs) {
  return execFileSync("git", ["-C", cwd, ...gitArgs], { encoding: "utf8" });
}

function normalizePath(path) {
  return path.replaceAll("\\", "/").normalize("NFC");
}

function repositoryPath(absolute) {
  const path = normalizePath(relative(repo, absolute));
  if (path === ".." || path.startsWith("../") || isAbsolute(path)) {
    throw new Error(`dependency escapes repository: ${absolute}`);
  }
  return path;
}

async function localImports(path) {
  const text = await readFile(join(repo, path), "utf8");
  const imports = [];
  for (const match of text.matchAll(importPattern)) {
    if (!match[1].startsWith(".")) continue;
    let dependency = repositoryPath(resolve(repo, dirname(path), match[1]));
    if (extname(dependency) === "") dependency += ".mjs";
    imports.push(dependency);
  }
  return imports;
}

async function moduleClosure(roots) {
  const closure = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const path = normalizePath(queue.shift());
    if (closure.has(path)) continue;
    closure.add(path);
    try {
      await readFile(join(repo, path));
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const dependency of await localImports(path)) queue.push(dependency);
  }
  return closure;
}

const trackedPaths = git(repo, "ls-files", "-z").split("\0").filter(Boolean).map(normalizePath);
const tracked = new Set(trackedPaths);
const expected = await moduleClosure([...entryPoints, ...sharedBrowserModules]);
for (const path of fixedAssets) expected.add(path);
for (const path of trackedPaths) {
  if (allowedTrees.some((prefix) => path.startsWith(prefix))) expected.add(path);
}

for (const testPath of trackedPaths.filter((path) => path.startsWith("tests-js/") && path.endsWith(".test.mjs"))) {
  if (excludedPublicTests.has(testPath)) continue;
  const dependencies = await moduleClosure([testPath]);
  dependencies.delete(testPath);
  if ([...dependencies].every((path) => expected.has(path))) expected.add(testPath);
}

const expectedPaths = [...expected].sort();
const unexpectedPaths = trackedPaths.filter((path) => !expected.has(path)).sort();
const missingPaths = expectedPaths.filter((path) => !tracked.has(path));
const rejectedPaths = trackedPaths.filter((path) => forbiddenPath.test(path));
const textFindings = [];
for (const path of trackedPaths) {
  if (forbiddenPath.test(path) || textAuditExclusions.has(path)) continue;
  try {
    const text = await readFile(join(repo, path), "utf8");
    const withoutWebUrls = text.replaceAll(/https?:\/\/[^\s)`'"<>]+/g, "");
    if (forbiddenText.test(withoutWebUrls)) textFindings.push(path);
  } catch {
    // Exact-set validation still rejects an unapproved binary path.
  }
}

if (print0) {
  process.stdout.write(Buffer.from(`${expectedPaths.join("\0")}\0`, "utf8"));
} else {
  const result = {
    schema: "s2-bot-lab/publication-manifest/1",
    generatedAt: new Date().toISOString(),
    repository: repo,
    sourceCommit: git(repo, "rev-parse", "HEAD").trim(),
    treeOid: git(repo, "show", "-s", "--format=%T", "HEAD").trim(),
    toolingCommit: git(toolingRepo, "rev-parse", "HEAD").trim(),
    paths: expectedPaths,
    trackedFileCount: trackedPaths.length,
    unexpectedPaths,
    missingPaths,
    rejectedPaths,
    textFindings,
    pass: unexpectedPaths.length === 0 && missingPaths.length === 0 &&
      rejectedPaths.length === 0 && textFindings.length === 0,
  };
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(result));
  if (!result.pass) process.exitCode = 1;
}
