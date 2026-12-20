// The GitHub Pages copy of the site (scripts/build-pages-redirect.mjs): its pages send visitors to the same path on the
// Cloudflare site after removing this app's coi-sw.js service worker, and its other files stay.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { CLOUDFLARE_ORIGIN, buildRedirectSite, isAppIsolationWorker, redirectPage, redirectTarget } from "../scripts/build-pages-redirect.mjs";

test("a GitHub Pages location maps to its page (root or /preview/), query and fragment on the Cloudflare site", () => {
  const at = (pathname, search = "", hash = "") => redirectTarget({ pathname, search, hash });
  assert.equal(at("/s2-bot-lab/"), `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(at("/s2-bot-lab/index.html"), `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(at("/s2-bot-lab/preview/", "?seed=3", "#replay"), `${CLOUDFLARE_ORIGIN}/preview/?seed=3#replay`);
  assert.equal(at("/s2-bot-lab/preview/index.html"), `${CLOUDFLARE_ORIGIN}/preview/`);
  assert.equal(at("/s2-bot-lab/preview/missing", "?q=1"), `${CLOUDFLARE_ORIGIN}/preview/?q=1`, "a missing path goes to the page above it");
  assert.equal(at("/s2-bot-lab/missing"), `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(at("/s2-bot-lab"), `${CLOUDFLARE_ORIGIN}/`, "outside the project path goes to the root");
  assert.equal(at("/other/"), `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(at("/s2-bot-lab//evil.example/"), `${CLOUDFLARE_ORIGIN}/`, "never leaves the Cloudflare origin");
});

test("only this app's coi-sw.js at the root or /preview/ scope is removed", () => {
  const reg = (scope, script, state = "active") => ({ scope: `https://61bi-234469.github.io${scope}`, [state]: { scriptURL: `https://61bi-234469.github.io${script}` } });
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/", "/s2-bot-lab/coi-sw.js")), true);
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/preview/", "/s2-bot-lab/preview/coi-sw.js", "waiting")), true);
  assert.equal(isAppIsolationWorker(reg("/other-project/", "/other-project/coi-sw.js")), false);
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/", "/s2-bot-lab/other-sw.js")), false);
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/sub/", "/s2-bot-lab/sub/coi-sw.js")), false);
  assert.equal(isAppIsolationWorker({ scope: "https://61bi-234469.github.io/s2-bot-lab/" }), false);
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/?x=1", "/s2-bot-lab/coi-sw.js")), false, "a scope with a query is not this app's");
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/?", "/s2-bot-lab/coi-sw.js")), false, "nor one with an empty query");
  assert.equal(isAppIsolationWorker(reg("/s2-bot-lab/", "/s2-bot-lab/coi-sw.js?v=2")), false);
});

test("the redirect page's script unregisters this app's workers before it replaces the location", async () => {
  const html = redirectPage({ canonical: `${CLOUDFLARE_ORIGIN}/preview/` });
  assert.match(html, /<link rel="canonical" href="https:\/\/s2-bot-lab\.61bi\.workers\.dev\/preview\/">/);
  assert.doesNotMatch(html, /http-equiv="refresh"/i);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const events = [];
  const registration = (scope, script) => ({ scope, active: { scriptURL: script }, unregister: async () => { events.push(`unregister ${scope}`); return true; } });
  const registrations = [
    registration("https://61bi-234469.github.io/s2-bot-lab/", "https://61bi-234469.github.io/s2-bot-lab/coi-sw.js"),
    registration("https://61bi-234469.github.io/s2-bot-lab/preview/", "https://61bi-234469.github.io/s2-bot-lab/preview/coi-sw.js"),
    registration("https://61bi-234469.github.io/other/", "https://61bi-234469.github.io/other/coi-sw.js"),
  ];
  let replaced;
  const done = new Promise((resolve) => { replaced = resolve; });
  const location = { pathname: "/s2-bot-lab/preview/", search: "?a=1", hash: "", replace: (href) => { events.push(`replace ${href}`); replaced(); } };
  vm.runInNewContext(script, { location, navigator: { serviceWorker: { getRegistrations: async () => registrations } }, setTimeout, URL, Promise });
  await done;
  assert.deepEqual(events, [
    "unregister https://61bi-234469.github.io/s2-bot-lab/",
    "unregister https://61bi-234469.github.io/s2-bot-lab/preview/",
    `replace ${CLOUDFLARE_ORIGIN}/preview/?a=1`,
  ]);
  // The page goes on without service workers, when listing them fails, and when one unregister fails or another
  // never answers (after at most 3 s; the timer here runs at once).
  const run = (serviceWorker, timer = setTimeout) => new Promise((resolve) => vm.runInNewContext(script, {
    location: { pathname: "/s2-bot-lab/", search: "", hash: "", replace: resolve }, navigator: { serviceWorker }, setTimeout: timer, URL, Promise,
  }));
  assert.equal(await run(undefined), `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(await run({ getRegistrations: async () => { throw new Error("blocked"); } }), `${CLOUDFLARE_ORIGIN}/`);
  // One unregister fails and the other never answers: the page waits for the 3 s timer, not for the first failure.
  const stuck = { ...registrations[0], unregister: () => new Promise(() => {}) };
  const failing = { ...registrations[1], unregister: async () => { throw new Error("failed"); } };
  let fireTimer = null, early = null;
  const waited = run({ getRegistrations: async () => [stuck, failing] }, (callback, ms) => { assert.equal(ms, 3000); fireTimer = callback; });
  waited.then((href) => { early ??= href; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(early, null, "no redirect before the timer");
  fireTimer();
  assert.equal(await waited, `${CLOUDFLARE_ORIGIN}/`);
  assert.equal(await run({ getRegistrations: () => new Promise(() => {}) }, (callback) => setTimeout(callback, 0)), `${CLOUDFLARE_ORIGIN}/`);
});

test("the redirect build replaces the pages, keeps the other files, and never deletes what it did not write", async () => {
  const root = mkdtempSync(join(tmpdir(), "pages-redirect-"));
  try {
    const site = join(root, "site");
    mkdirSync(join(site, "preview"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<html><head></head>app</html>");
    writeFileSync(join(site, "app.bundle.js"), "stable");
    writeFileSync(join(site, "coi-sw.js"), "sw");
    writeFileSync(join(site, "_headers"), "/*\n  X: 1\n");
    writeFileSync(join(site, "preview", "index.html"), "<html><head></head>preview</html>");
    writeFileSync(join(site, "preview", "app.bundle.js"), "preview");
    const out = await buildRedirectSite({ site, out: join(root, "pages-site") });
    for (const [page, canonical] of [["index.html", "/"], ["404.html", "/"], ["preview/index.html", "/preview/"]]) {
      assert.match(readFileSync(join(out, page), "utf8"), new RegExp(`rel="canonical" href="${CLOUDFLARE_ORIGIN}${canonical}"`), page);
    }
    assert.equal(readFileSync(join(out, "app.bundle.js"), "utf8"), "stable");
    assert.equal(readFileSync(join(out, "preview", "app.bundle.js"), "utf8"), "preview");
    assert.equal(existsSync(join(out, "coi-sw.js")), true);
    assert.equal(existsSync(join(out, "_headers")), false);
    assert.equal(readFileSync(join(site, "index.html"), "utf8"), "<html><head></head>app</html>", "the input is unchanged");
    await buildRedirectSite({ site, out });
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "keep.txt"), "keep");
    await assert.rejects(buildRedirectSite({ site, out: other }), /not an earlier redirect build/);
    await assert.rejects(buildRedirectSite({ site, out: join(site, "pages") }), /may not contain one another/);
    assert.equal(readFileSync(join(other, "keep.txt"), "utf8"), "keep");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a directory that is a link in the site is copied as a directory, so its page is never written through", async () => {
  const root = mkdtempSync(join(tmpdir(), "pages-redirect-"));
  try {
    const site = join(root, "site"), elsewhere = join(root, "elsewhere");
    mkdirSync(site);
    mkdirSync(elsewhere);
    writeFileSync(join(site, "index.html"), "<html><head></head>app</html>");
    writeFileSync(join(elsewhere, "index.html"), "<html><head></head>preview</html>");
    symlinkSync(elsewhere, join(site, "preview"), "junction");
    const out = await buildRedirectSite({ site, out: join(root, "pages-site") });
    assert.equal(readFileSync(join(elsewhere, "index.html"), "utf8"), "<html><head></head>preview</html>");
    assert.match(readFileSync(join(out, "preview", "index.html"), "utf8"), /rel="canonical" href="https:\/\/s2-bot-lab\.61bi\.workers\.dev\/preview\/"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// File links need a privilege on Windows; the test runs where the system allows them (Linux CI).
const fileLinks = (() => {
  const dir = mkdtempSync(join(tmpdir(), "file-link-"));
  try { writeFileSync(join(dir, "a"), ""); symlinkSync(join(dir, "a"), join(dir, "b"), "file"); return true; }
  catch { return false; }
  finally { rmSync(dir, { recursive: true, force: true }); }
})();

test("a page that is a link in the site is replaced in the copy, never written through", { skip: !fileLinks && "file links are not allowed here" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pages-redirect-"));
  try {
    const site = join(root, "site");
    mkdirSync(join(site, "preview"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<html><head></head>app</html>");
    const real = join(root, "real-index.html");
    writeFileSync(real, "<html><head></head>real</html>");
    symlinkSync(real, join(site, "preview", "index.html"), "file");
    const out = await buildRedirectSite({ site, out: join(root, "pages-site") });
    assert.equal(readFileSync(real, "utf8"), "<html><head></head>real</html>");
    assert.match(readFileSync(join(out, "preview", "index.html"), "utf8"), /rel="canonical"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
