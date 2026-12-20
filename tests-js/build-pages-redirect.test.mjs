// The GitHub Pages copy of the site (scripts/build-pages-redirect.mjs): its pages send visitors to the same path on the
// Cloudflare site after removing this app's coi-sw.js service worker, and its other files stay.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  // Without service workers the page still goes on.
  const moved = new Promise((resolve) => vm.runInNewContext(script, { location: { pathname: "/s2-bot-lab/", search: "", hash: "", replace: resolve }, navigator: {}, setTimeout, URL, Promise }));
  assert.equal(await moved, `${CLOUDFLARE_ORIGIN}/`);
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
