// The hosted site (scripts/assemble-site.mjs, wrangler.jsonc): stable build at the root, development build under
// /preview/ with noindex, and one `_headers` that makes the pages cross-origin isolated (the stable ones only when asked).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ISOLATION_HEADERS, SITE_ROOT_FILES, assembleSite, rootAssetName, siteHeaders } from "../scripts/assemble-site.mjs";

function pageBuild(root, name, files = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), `<!doctype html>\n<html><head>\n<title>${name}</title></head></html>\n`);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

test("the assembled site puts stable at the root, development under /preview/ with noindex, and one _headers", async () => {
  const root = mkdtempSync(join(tmpdir(), "assemble-site-"));
  try {
    const stable = pageBuild(root, "stable", { "app.bundle.js": "stable", "cold_clear_2_s2.wasm": "w" });
    const preview = pageBuild(root, "preview", { "app.bundle.js": "preview", _headers: "/*\n  X-Stray: 1\n" });
    const out = await assembleSite({ stable, preview, out: join(root, "site"), isolateStable: true });
    assert.equal(readFileSync(join(out, "app.bundle.js"), "utf8"), "stable");
    assert.equal(readFileSync(join(out, "preview/app.bundle.js"), "utf8"), "preview");
    assert.doesNotMatch(readFileSync(join(out, "index.html"), "utf8"), /noindex/);
    assert.match(readFileSync(join(out, "preview/index.html"), "utf8"), /<head>\n<meta name="robots" content="noindex, nofollow">/);
    assert.equal(existsSync(join(out, "preview/_headers")), false, "only the root _headers is served");
    const headers = readFileSync(join(out, "_headers"), "utf8");
    assert.equal(headers, siteHeaders({ preview: true, isolateStable: true }));
    assert.match(headers, /^\/\*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: same-origin\n\/preview\/\*\n  X-Robots-Tag: noindex, nofollow\n$/m);
    // Without isolateStable only /preview/ is isolated.
    await assembleSite({ stable, preview, out });
    assert.match(readFileSync(join(out, "_headers"), "utf8"), /^# Generated[^\n]*\n\/preview\/\*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: same-origin\n  X-Robots-Tag: noindex, nofollow\n$/);
    // A later assembly replaces the earlier one.
    writeFileSync(join(out, "stale.js"), "old");
    await assembleSite({ stable, out, isolateStable: true });
    assert.equal(existsSync(join(out, "stale.js")), false);
    assert.equal(existsSync(join(out, "preview")), false);
    assert.doesNotMatch(readFileSync(join(out, "_headers"), "utf8"), /preview/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the assembly never deletes a directory it did not write, nor writes inside a page build", async () => {
  const root = mkdtempSync(join(tmpdir(), "assemble-site-"));
  try {
    const stable = pageBuild(root, "stable");
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "keep.txt"), "keep");
    await assert.rejects(assembleSite({ stable, out: other }), /not empty and is not an earlier assembly/);
    assert.equal(readFileSync(join(other, "keep.txt"), "utf8"), "keep");
    await assert.rejects(assembleSite({ stable, out: stable }), /may not contain one another/);
    await assert.rejects(assembleSite({ stable, out: join(stable, "site") }), /may not contain one another/);
    // A page build inside an earlier assembly: replacing that assembly would delete the build.
    const earlier = await assembleSite({ stable, out: join(root, "site") });
    const nested = pageBuild(earlier, "build");
    await assert.rejects(assembleSite({ stable: nested, out: earlier }), /may not contain one another/);
    await assert.rejects(assembleSite({ stable: nested, out: root }), /may not contain one another/);
    assert.equal(existsSync(join(nested, "index.html")), true);
    // A name that starts with ".." is a child, not a parent: inside the build it is refused, beside it it is outside.
    await assert.rejects(assembleSite({ stable, out: join(stable, "..site") }), /may not contain one another/);
    await assembleSite({ stable, out: join(root, "..site") });
    // A link inside a build to an empty directory elsewhere is still inside the build.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(stable, "linked"), "junction");
    await assert.rejects(assembleSite({ stable, out: join(stable, "linked") }), /may not contain one another|is a link/);
    assert.equal(existsSync(join(stable, "linked")), true);
    // The same through a link to the build itself, and an output that is a link outside every build.
    const alias = join(root, "alias");
    symlinkSync(stable, alias, "junction");
    await assert.rejects(assembleSite({ stable, out: join(alias, "linked") }), /may not contain one another|is a link/);
    assert.equal(existsSync(join(stable, "linked")), true);
    const outsideLink = join(root, "outside-link");
    symlinkSync(elsewhere, outsideLink, "junction");
    await assert.rejects(assembleSite({ stable, out: outsideLink }), /is a link/);
    assert.equal(existsSync(outsideLink), true);
    await assert.rejects(assembleSite({ stable: other, out: join(root, "site") }), /not a page build/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("wrangler.jsonc serves the assembled site as plain static assets", () => {
  const text = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  assert.equal(config.main, undefined, "assets only: no Worker script");
  assert.deepEqual(config.assets, { directory: "./site", html_handling: "auto-trailing-slash", not_found_handling: "none" });
  assert.deepEqual(Object.keys(ISOLATION_HEADERS), ["Cross-Origin-Opener-Policy", "Cross-Origin-Embedder-Policy", "Cross-Origin-Resource-Policy"]);
});

test("the root files are served as they are at the site root, and never replace a file of the site", async () => {
  const root = mkdtempSync(join(tmpdir(), "assemble-site-"));
  try {
    const stable = pageBuild(root, "stable", { "app.bundle.js": "stable" });
    const preview = pageBuild(root, "preview");
    // The repository's own root files, by default: the Search Console verification file, byte for byte, as the asset
    // that auto-trailing-slash serves at /google47229da306c3f676.html itself (an asset of that name would redirect).
    const out = await assembleSite({ stable, preview, out: join(root, "site"), isolateStable: true });
    const verification = "google47229da306c3f676.html";
    assert.equal(rootAssetName(verification), `${verification}.html`);
    assert.equal(rootAssetName("robots.txt"), "robots.txt");
    assert.deepEqual(readFileSync(join(out, `${verification}.html`)), readFileSync(join(SITE_ROOT_FILES, verification)));
    assert.equal(readFileSync(join(out, `${verification}.html`), "utf8"), `google-site-verification: ${verification}`);
    assert.equal(existsSync(join(out, verification)), false);
    assert.equal(existsSync(join(out, "preview", `${verification}.html`)), false);
    // A root file with the name of a stable file, the headers, or /preview/ is refused.
    // A root file whose asset name (old.html.html) is a file of the stable build is refused too.
    const stableWithAsset = pageBuild(root, "stable-asset", { "old.html.html": "x" });
    const assetFiles = join(root, "root-asset");
    mkdirSync(assetFiles);
    writeFileSync(join(assetFiles, "old.html"), "x");
    await assert.rejects(assembleSite({ stable: stableWithAsset, out, rootFiles: assetFiles }), /would replace a file of the site/);
    for (const name of ["app.bundle.js", "index.html", "_headers", "preview"]) {
      const files = join(root, `root-${name}`);
      mkdirSync(files);
      writeFileSync(join(files, name), "x");
      await assert.rejects(assembleSite({ stable, preview, out, rootFiles: files }), /would replace a file of the site/);
    }
    // A refused assembly leaves the earlier one in place.
    assert.equal(existsSync(join(out, `${verification}.html`)), true);
    const nested = join(root, "root-nested");
    mkdirSync(join(nested, "dir"), { recursive: true });
    await assert.rejects(assembleSite({ stable, out, rootFiles: nested }), /is not a file/);
    // No root files.
    await assembleSite({ stable, out, rootFiles: null });
    assert.equal(existsSync(join(out, `${verification}.html`)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
