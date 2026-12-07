// tests/site-integrity.test.mjs
// ---------------------------------------------------------------------------
// Regression tests for scripts/check-site.mjs plus a whole-site integrity run
// against a fresh Jekyll build.
//
//   bundle exec jekyll build && node --test 'tests/**/*.test.mjs'
//   SITE_DIR=/path/to/build node --test tests/site-integrity.test.mjs
//
// The unit tests use in-memory HTML strings and a temp directory, so they run
// without a build and without network access.
//
// The whole-site test is skipped (t.skip) in two cases only:
//   - there is no build at all, or
//   - SITE_DIR and CI are both unset, ./_site is exactly the snapshot that git
//     tracks (git status shows no change under _site/), and that snapshot has
//     collection documents without a page. The tracked August 2026 _site/ is
//     such a snapshot.
// Any other build (SITE_DIR set, CI set, or a ./_site that jekyll rebuilt)
// FAILS on every collection document without a page, whatever the number.
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseSrcset,
  toSitePath,
  resolveTarget,
  pageUrlPath,
  isIgnorableFragment,
  findCssImports,
  extractCssUrls,
  analyzeHtml,
  tokenize,
  checkSite,
  ERROR_CATEGORIES,
} from "../scripts/check-site.mjs";

const CHECK_SITE = fileURLToPath(new URL("../scripts/check-site.mjs", import.meta.url));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- helpers
function makeSite(files) {
  const dir = mkdtempSync(join(tmpdir(), "vjstv-site-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}
const page = (title, body, head = "") =>
  `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
const byCat = (result, cat) => result.issues.filter((i) => i.category === cat);

// ---------------------------------------------------------------- URL resolution
test("toSitePath: relative, root-relative, same-origin absolute and external", () => {
  assert.deepEqual(toSitePath("/artists/quayola", "/"), { path: "/artists/quayola", hash: "", query: "" });
  assert.equal(toSitePath("quayola", "/artists/").path, "/artists/quayola");
  assert.equal(toSitePath("../events/", "/artists/quayola.html").path, "/events/");
  assert.equal(toSitePath("https://vjstv.com/terms#submissions", "/").path, "/terms");
  assert.equal(toSitePath("https://vjstv.com/terms#submissions", "/").hash, "submissions");
  assert.equal(toSitePath("//vjstv.com/live/", "/").path, "/live/");
  assert.equal(toSitePath("/search/?query=TouchDesigner#r", "/").path, "/search/");
  assert.equal(toSitePath("/search/?query=TouchDesigner#r", "/").query, "?query=TouchDesigner");
  assert.equal(toSitePath("/assets/images/a%20b.jpg", "/").path, "/assets/images/a b.jpg");
  // ignored: external, non-navigational schemes
  for (const ext of ["https://vimeo.com/1", "//cdn.example.com/x.js", "mailto:a@b.c", "tel:+1", "data:image/png;base64,AA", "javascript:void(0)"]) {
    assert.equal(toSitePath(ext, "/"), null, ext);
  }
  // unrendered Liquid / template literals are flagged, not resolved
  assert.equal(toSitePath("{{ page.url }}", "/").template, true);
});

test("resolveTarget: Jekyll pretty URLs map to files", () => {
  const files = new Set(["index.html", "terms.html", "events/index.html", "artists/quayola.html", "assets/a.css"]);
  const exists = (f) => files.has(f);
  assert.equal(resolveTarget("/", exists), "index.html");
  assert.equal(resolveTarget("/terms", exists), "terms.html");
  assert.equal(resolveTarget("/terms/", exists), "terms.html");
  assert.equal(resolveTarget("/terms.html", exists), "terms.html");
  assert.equal(resolveTarget("/events", exists), "events/index.html");
  assert.equal(resolveTarget("/events/", exists), "events/index.html");
  assert.equal(resolveTarget("/events/index.html", exists), "events/index.html");
  assert.equal(resolveTarget("/artists/quayola", exists), "artists/quayola.html");
  assert.equal(resolveTarget("/assets/a.css", exists), "assets/a.css");
  assert.equal(resolveTarget("/artists/nobody", exists), null);
  assert.equal(resolveTarget("/assets/missing.jpg", exists), null);
});

test("pageUrlPath gives the URL a file is served at", () => {
  assert.equal(pageUrlPath("index.html"), "/");
  assert.equal(pageUrlPath("events/index.html"), "/events/");
  assert.equal(pageUrlPath("artists/quayola.html"), "/artists/quayola.html");
});

test("isIgnorableFragment: browser-handled and client-route fragments", () => {
  assert.equal(isIgnorableFragment(""), true);
  assert.equal(isIgnorableFragment("top"), true);
  assert.equal(isIgnorableFragment("!/route"), true);
  assert.equal(isIgnorableFragment("/tab"), true);
  assert.equal(isIgnorableFragment("q=1"), true);
  assert.equal(isIgnorableFragment(":~:text=hello"), true);
  assert.equal(isIgnorableFragment("submissions"), false);
});

// ---------------------------------------------------------------- srcset / CSS parsing
test("parseSrcset handles density, width and comma-separated candidates", () => {
  assert.deepEqual(parseSrcset("a.jpg 1x, b.jpg 2x").map((c) => c.url), ["a.jpg", "b.jpg"]);
  assert.deepEqual(parseSrcset("/i/a-480.webp 480w,/i/a-960.webp 960w"), [
    { url: "/i/a-480.webp", descriptor: "480w" },
    { url: "/i/a-960.webp", descriptor: "960w" },
  ]);
  assert.deepEqual(parseSrcset("only.png").map((c) => c.url), ["only.png"]);
  assert.deepEqual(parseSrcset("a.png, b.png 2x").map((c) => c.url), ["a.png", "b.png"]);
  // Per the HTML srcset algorithm a comma is only a separator when it ends a
  // URL token, so "a.png,b.png" is ONE (odd) URL, exactly as browsers see it.
  assert.deepEqual(parseSrcset("a.png,b.png 2x").map((c) => c.url), ["a.png,b.png"]);
  assert.deepEqual(parseSrcset("a.png 1x,b.png 2x").map((c) => c.url), ["a.png", "b.png"]);
  assert.deepEqual(parseSrcset("  \n a.jpg   1.5x ,\n b.jpg 3x  ").map((c) => [c.url, c.descriptor]), [["a.jpg", "1.5x"], ["b.jpg", "3x"]]);
  assert.deepEqual(parseSrcset(""), []);
});

test("CSS helpers find url() targets and @import, ignoring comments", () => {
  const css = `/* @import url('x.css'); */\n@import url("https://fonts.example/a.css");\n@import 'local.css';\n.a{background:url( '../img/a.png' )}\n.b{background:url(b.webp)}`;
  assert.deepEqual(findCssImports(css).map((i) => i.url), ["https://fonts.example/a.css", "local.css"]);
  assert.deepEqual(extractCssUrls(css).map((u) => u.url), ["x.css", "https://fonts.example/a.css", "../img/a.png", "b.webp"]);
  // The string form of @import is only found by findCssImports (isUrl false),
  // so checkSite must check its target itself.
  assert.deepEqual(findCssImports(css).map((i) => i.isUrl), [true, false]);
  // image-set() with quoted strings, and url() candidates inside it (once).
  assert.deepEqual(
    extractCssUrls(`.h{background-image:-webkit-image-set("a.webp" 1x, 'a-2x.webp' 2x)}.i{background:image-set(url(b.avif) 1x, "b.png" 2x)}`).map((u) => u.url),
    ["a.webp", "a-2x.webp", "b.avif", "b.png"]);
});

test("tokenize: quoted/unquoted attributes, raw text and comments", () => {
  const toks = tokenize(`<!-- <a href="/no"> --><a href=/yes data-x='1' hidden>t</a><script>if (a<b) x("<a href='/script'>")</script>`);
  const opens = toks.filter((t) => t.type === "open");
  assert.deepEqual(opens.map((t) => t.name), ["a", "script"]);
  assert.equal(opens[0].attrs.href, "/yes");
  assert.equal(opens[0].attrs["data-x"], "1");
  assert.ok("hidden" in opens[0].attrs);
  assert.ok(toks.some((t) => t.raw && t.rawIn === "script" && t.text.includes("/script'")));
});

// ---------------------------------------------------------------- page analysis
test("analyzeHtml collects references from every media attribute", () => {
  const html = page("T", `
    <a href="/terms#submissions">Terms</a>
    <img src="/a.jpg" srcset="/a-2x.jpg 2x" width="10" height="10">
    <picture><source srcset="/p.avif 1x, /p2.avif 2x" type="image/avif"></picture>
    <video poster="/poster.webp"><source src="/v.mp4"></video>
    <div style="background-image:url('/bg.jpg')"></div>
    <script src="/app.js"></script>`,
    `<link rel="stylesheet" href="/s.css"><link rel="preconnect" href="https://fonts.googleapis.com"><meta property="og:image" content="https://vjstv.com/og.webp">`);
  const a = analyzeHtml(html);
  const urls = a.refs.map((r) => r.url).sort();
  assert.deepEqual(urls, ["/a-2x.jpg", "/a.jpg", "/app.js", "/bg.jpg", "/p.avif", "/p2.avif", "/poster.webp", "/s.css", "/terms#submissions", "/v.mp4", "https://vjstv.com/og.webp"].sort());
  assert.equal(a.refs.find((r) => r.url === "/terms#submissions").kind, "page");
  assert.equal(a.refs.find((r) => r.url === "/poster.webp").kind, "media");
  assert.deepEqual(a.stylesheets, ["/s.css"]);
  assert.equal(a.title, "T");
});

test("analyzeHtml collects captions, frames, GET forms, objects and SVG references", () => {
  const a = analyzeHtml(page("T", `
    <video src="/v.mp4"><track kind="captions" src="/captions/en.vtt" srclang="en"></video>
    <iframe src="/embed/player/"></iframe>
    <form action="/search"></form><form action="/submit/" method="GET"></form>
    <form action="/api/submit" method="post"></form><form action="/nope/" method="post"></form>
    <object data="/assets/diagram.svg"></object>
    <svg><use href="/assets/sprite.svg#play"></use><use xlink:href="#local"></use><image href="/assets/i.png"/></svg>
    <style>@import "/assets/extra.css";</style>`));
  const got = a.refs.map((r) => `${r.kind} ${r.el} ${r.attr} ${r.url}`).sort();
  assert.deepEqual(got, [
    "media style @import /assets/extra.css",
    "media image href /assets/i.png",
    "media object data /assets/diagram.svg",
    "media track src /captions/en.vtt",
    "media use href /assets/sprite.svg#play",
    "media use xlink:href #local",
    "media video src /v.mp4",
    "page form action /search",
    "page form action /submit/",
    "page iframe src /embed/player/",
  ].sort());
});

test("analyzeHtml: dead controls are reported only when visible", () => {
  const a = analyzeHtml(page("T", `
    <a href="#">Contact</a>
    <a href="javascript:void(0)" role="button">Open</a>
    <div hidden><a href="#">hidden</a></div>
    <a href="#section">ok</a>`));
  const dead = a.warnings.filter((w) => w.category === "dead-control");
  assert.equal(dead.length, 2);
  assert.match(dead[1].message, /role=button/);
});

test("analyzeHtml: image CWV heuristics", () => {
  const imgs = [
    `<img src="/1.jpg" width="1" height="1">`,
    `<img src="/2.jpg" style="aspect-ratio:16/9">`,
    `<img src="/3.jpg" width="1" height="1">`, // below fold, not lazy
    `<img src="/4.jpg" width="1" height="1" loading="lazy">`,
    `<img src="/5.jpg" loading="lazy">`, // no dimensions
  ].join("");
  const a = analyzeHtml(page("T", imgs));
  assert.deepEqual(a.warnings.filter((w) => w.category === "img-not-lazy").map((w) => w.target), ["/3.jpg"]);
  assert.deepEqual(a.warnings.filter((w) => w.category === "img-no-dimensions").map((w) => w.target), ["/5.jpg"]);
});

test("analyzeHtml: LIVE NOW / ON AIR needs a data-live-verified flag", () => {
  const a = analyzeHtml(page("T", `
    <span class="badge">LIVE NOW</span>
    <div data-live-verified="true"><span>On Air</span></div>
    <div data-live-verified="false"><span>on air</span></div>
    <script>el.textContent = "ON AIR";</script>
    <script data-live-verified>el.textContent = "LIVE NOW";</script>
    <script type="application/ld+json">{"name":"Live now"}</script>
    <p>Upcoming broadcast</p>`));
  const live = a.warnings.filter((w) => w.category === "unverified-live");
  assert.equal(live.length, 3, JSON.stringify(live));
  assert.ok(live.some((w) => /script string/.test(w.message)));
});

test("analyzeHtml: live claims across inline markup, labels, attributes and classes", () => {
  const hits = (body) => analyzeHtml(page("T", body)).warnings.filter((w) => w.category === "unverified-live");
  // Must be reported.
  for (const body of [
    `<span class="badge">LIVE&nbsp;NOW</span>`,
    `<span class="badge">LIVE\n   NOW</span>`,
    `<span class="badge"><span>LIVE</span> <span>NOW</span></span>`,
    `<span class="badge"><b>Streaming</b> now</span>`,
    `<span class="badge" aria-label="Live now"></span>`,
    `<div class="hero-badge" title="On Air"></div>`,
    // The always-on /live/ hero badge (baseline live/index.html:753) as one label.
    `<p class="kicker">LIVE BROADCAST</p>`,
    `<script>var labels = { 1: 'LIVE BROADCAST' };</script>`,
  ]) assert.equal(hits(body).length, 1, body);
  // A live-badge/live-dot class is an indicator even with no words.
  const badge = hits(`<div class="vjs-live-badge" id="channel-badge"><span class="vjs-live-dot"></span>LIVE BROADCAST</div>`);
  assert.deepEqual(badge.map((w) => w.target).sort(), ["LIVE BROADCAST", "vjs-live-badge", "vjs-live-dot"]);
  assert.equal(hits(`<a href="/live"><span class="vjstv-live-indicator" aria-hidden="true"></span> Live</a>`).length, 1);
  assert.equal(hits(`<span class="pgrid-live-indicator"></span>`).length, 1);
  // Verified: nothing reported.
  assert.equal(hits(`<div data-live-verified><span class="vjs-live-badge"><span class="vjs-live-dot"></span>LIVE&nbsp;NOW</span></div>`).length, 0);
  // Must NOT be reported: ordinary copy, word fragments, event formats, prose.
  for (const body of [
    `<p>Projection mapping is alive nowadays in every club.</p>`,
    `<p>Shot on a Phantom ON AIRcraft</p>`,
    `<span class="vjs-tag">Live Stream</span>`,
    `<option value="live stream">Live Stream</option>`,
    `<p>The festival was recorded as a live broadcast for Arte in 2019 and later released.</p>`,
    `<p>LIVE</p><p>NOW</p>`,
    `<a href="/live/">Live</a>`,
    `<div class="deliver-dot">x</div><div class="olive-badge">x</div>`,
  ]) assert.equal(hits(body).length, 0, body);
  // Line numbers point at the claim, not at the start of the block.
  const multi = analyzeHtml(`<html><body>\n<div>\n<span>a</span>\n<span>LIVE</span>\nNOW</div></body></html>`);
  assert.equal(multi.warnings.find((w) => w.category === "unverified-live").line, 4);
});

test("analyzeHtml: inline @import and svg <title> do not leak into page title", () => {
  const a = analyzeHtml(`<html><head><title> Real  Title </title><style>@import url(/x.css);</style></head><body><svg><title>icon</title></svg></body></html>`);
  assert.equal(a.title, "Real Title");
  assert.equal(a.warnings.filter((w) => w.category === "css-import").length, 1);
});

// ---------------------------------------------------------------- site-level checks on a fixture
test("checkSite: broken links, fragments, media, titles on a fixture build", (t) => {
  const dir = makeSite({
    "index.html": page("Home", `
      <a href="/terms#submissions">ok fragment</a>
      <a href="/terms#nope">bad fragment</a>
      <a href="/events/">events</a>
      <a href="/events/missing-event">broken</a>
      <a href="https://vjstv.com/artists/quayola">abs ok</a>
      <a href="https://vimeo.com/1">external</a>
      <a href="/api/submit">dynamic</a>
      <a href="#local">local ok</a><a href="#ghost">local bad</a><span id="local"></span>
      <img src="/assets/ok.jpg" width="1" height="1"><img src="/assets/gone.jpg" width="1" height="1">
      <video poster="/assets/poster-missing.webp"></video>`,
      `<link rel="stylesheet" href="/assets/site.css"><meta property="og:image" content="https://vjstv.com/assets/og-missing.webp">`),
    "terms.html": page("Terms", `<h2 id="submissions">Submissions</h2>`),
    "events/index.html": page("Events", ""),
    "artists/quayola.html": page("Dup", ""),
    "artists/other.html": page("Dup", ""),
    "empty.html": page("", ""),
    "assets/ok.jpg": "x",
    "assets/site.css": `@import url("fonts.css");\n.a{background:url(../assets/ok.jpg)}\n.b{background:url(missing-bg.png)}`,
    "sitemap.xml": `<urlset><url><loc>https://vjstv.com/terms</loc></url><url><loc>https://vjstv.com/gone/</loc></url></urlset>`,
    "search.json": JSON.stringify([{ url: "/artists/quayola" }, { url: "/artists/ghost" }]),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = checkSite(dir);
  assert.deepEqual(byCat(r, "broken-link").map((i) => i.target).sort(), ["/artists/ghost", "/events/missing-event", "https://vjstv.com/gone/"].sort());
  assert.deepEqual(byCat(r, "broken-fragment").map((i) => i.target).sort(), ["#ghost", "/terms#nope"]);
  assert.deepEqual(byCat(r, "missing-media").map((i) => i.target).sort(),
    ["/assets/gone.jpg", "/assets/poster-missing.webp", "fonts.css", "https://vjstv.com/assets/og-missing.webp", "missing-bg.png"].sort());
  assert.equal(byCat(r, "css-import").length, 1);
  assert.equal(byCat(r, "title-empty").length, 1);
  assert.equal(byCat(r, "title-duplicate").length, 2);
  assert.equal(r.summary.errors, 10);
});

test("checkSite: captions, frames, forms, objects, SVG and CSS @import targets must exist", (t) => {
  const dir = makeSite({
    "index.html": page("Home", `
      <video src="/assets/v.mp4"><track kind="captions" src="/assets/captions-missing.vtt"></video>
      <iframe src="/embed-missing/"></iframe><iframe src="https://player.vimeo.com/video/1"></iframe>
      <form action="/form-missing/"></form><form action="/search"></form><form action="/api/submit" method="post"></form>
      <object data="/assets/obj-missing.svg"></object>
      <svg><use href="/assets/sprite-missing.svg#i"></use><use href="#local"></use><image xlink:href="/assets/img-missing.png"/></svg>
      <div style="background-image:image-set('/assets/set-missing.webp' 1x)"></div>`,
      `<link rel="stylesheet" href="/assets/s.css">`),
    "search.html": page("Search", ""),
    "assets/v.mp4": "x",
    "assets/s.css": `@import "missing-import.css";\n@import url("missing-url-import.css");\n.a{background:url(v.mp4)}`,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = checkSite(dir);
  assert.deepEqual(byCat(r, "broken-link").map((i) => i.target).sort(), ["/embed-missing/", "/form-missing/"]);
  assert.deepEqual(byCat(r, "missing-media").map((i) => i.target).sort(), [
    "/assets/captions-missing.vtt", "/assets/img-missing.png", "/assets/obj-missing.svg",
    "/assets/set-missing.webp", "/assets/sprite-missing.svg#i", "missing-import.css", "missing-url-import.css",
  ]);
  // Each missing @import is reported once, not once per detector.
  assert.equal(byCat(r, "missing-media").filter((i) => /import/.test(i.target)).length, 2);
});

test("check-site CLI: piped --json and long text output are complete", (t) => {
  // More than 64 KiB of output: before the fix, process.exit() right after
  // stdout.write() cut piped output off at exactly 65,536 bytes.
  const links = Array.from({ length: 1500 }, (_, i) => `<a href="/missing/page-${i}/">x</a>`).join("\n");
  const dir = makeSite({ "index.html": page("Home", links) });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const json = spawnSync(process.execPath, [CHECK_SITE, dir, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(json.status, 1);
  assert.ok(json.stdout.length > 65536, `only ${json.stdout.length} bytes`);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.summary.errors, 1500);
  const text = spawnSync(process.execPath, [CHECK_SITE, dir, "--max", "100000"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(text.status, 1);
  assert.ok(text.stdout.length > 65536, `only ${text.stdout.length} bytes`);
  assert.match(text.stdout, /page-1499\//);
});

// ---------------------------------------------------------------- whole-site run
// Collection directory -> output folder (see _config.yml collections).
const COLLECTIONS = {
  _vjs: "artists", _projects: "projects", _studios: "studios", _technology: "technology",
  _events: "events", _loop_packs: "marketplace", _sponsors: "sponsors",
};

function jekyllSlug(name) {
  return name.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]+/gu, "-").replace(/^-+|-+$/g, "");
}

// Every collection document in the repo must have an output page in the build.
function missingCollectionOutputs(siteDir) {
  const missing = [];
  let total = 0;
  for (const [src, out] of Object.entries(COLLECTIONS)) {
    const dir = join(ROOT, src);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!/\.(md|markdown|html)$/.test(f)) continue;
      const fm = readFileSync(join(dir, f), "utf8").split(/^---\s*$/m)[1] || "";
      if (/^published:\s*false\s*$/m.test(fm)) continue;
      total++;
      const permalink = (/^permalink:\s*["']?([^"'\n]+)["']?\s*$/m.exec(fm) || [])[1];
      const route = permalink || `/${out}/${jekyllSlug(f.replace(/\.[^.]+$/, ""))}`;
      if (!resolveTarget(route, (rel) => existsSync(join(siteDir, rel)))) missing.push(route);
    }
  }
  return { missing, total };
}

// True when ./_site is byte-for-byte the snapshot git tracks (no modified,
// deleted or untracked files under _site/). A jekyll build into ./_site always
// changes it (feeds, sitemap), so this means "nobody rebuilt it". Any git
// failure counts as "not the tracked snapshot", so the test runs and fails
// loudly instead of skipping.
function isTrackedSnapshot(siteDir) {
  if (siteDir !== join(ROOT, "_site")) return false;
  try {
    const out = execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "_site"], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
    });
    return out.trim() === "";
  } catch {
    return false;
  }
}

// Why the whole-site test may skip a build that has missing collection pages,
// or null when it must fail. The number of missing pages never matters: a
// fresh build that lost a whole collection fails like one that lost one page.
function staleSkipReason({ explicit, trackedSnapshot, missing, total }) {
  if (!missing.length) return null;
  if (explicit) return null; // SITE_DIR or CI: always enforce
  if (!trackedSnapshot) return null; // ./_site was rebuilt: enforce
  return `./_site is the snapshot git tracks, not a fresh build (${missing.length}/${total} collection documents have no page); run bundle exec jekyll build, or set SITE_DIR`;
}

test("staleSkipReason: only the untouched tracked snapshot may skip, never SITE_DIR/CI or a rebuilt _site", () => {
  const missing = Array.from({ length: 61 }, (_, i) => `/studios/s${i}`); // a whole collection
  assert.equal(staleSkipReason({ explicit: true, trackedSnapshot: false, missing, total: 248 }), null);
  assert.equal(staleSkipReason({ explicit: true, trackedSnapshot: true, missing, total: 248 }), null);
  assert.equal(staleSkipReason({ explicit: false, trackedSnapshot: false, missing, total: 248 }), null);
  assert.equal(staleSkipReason({ explicit: false, trackedSnapshot: false, missing: ["/artists/x"], total: 248 }), null);
  assert.match(staleSkipReason({ explicit: false, trackedSnapshot: true, missing, total: 248 }), /snapshot git tracks/);
  assert.equal(staleSkipReason({ explicit: false, trackedSnapshot: true, missing: [], total: 248 }), null);
  // A SITE_DIR build is never "the tracked snapshot".
  assert.equal(isTrackedSnapshot(join(tmpdir(), "elsewhere")), false);
});

// Known failures on origin/main (5ff6897, 7 Dec 2026). Each entry names the
// branch expected to fix it and is pinned to the baseline count: `max` caps the
// number of matching findings across the site, `maxPerPage` caps them on any
// one page (for template-wide includes, so new pages do not break the test).
// More findings than the cap fail the test, so a NEW bare "ON AIR" or
// href="#" on an allowlisted page is caught. Fewer is fine: when a fix lands,
// the test prints a diagnostic asking for the entry to be removed or lowered.
// Anything NOT listed here fails the test.
const BASELINE_ALLOWLIST = [
  // ui/countries-map-list: artist and event country hubs cross-link to the
  // other collection's hub even when that country has no artists/events.
  { category: "broken-link", page: /^(artists|events)\/by-country\//, target: /^\/(artists|events)\/by-country\/[a-z0-9-]+\/$/, max: 14, owner: "ui/countries-map-list" },
  // ui/discover-credits: /technology/<slug>/projects/ hubs link to
  // /artists/by-technology/<slug>/ hubs that are not generated for that slug.
  { category: "broken-link", page: /^technology\/[a-z0-9-]+\/projects\//, target: /^\/artists\/by-technology\/[a-z0-9-]+\/$/, max: 2, owner: "ui/discover-credits" },
  // ui/discover-credits (directory cards + vjs-detail media fallbacks):
  // recently added artists/studios reference portrait files that were never
  // committed. Do not invent portraits; fall back or drop the image field.
  { category: "missing-media", target: /\/assets\/images\/artists\/(beeple|big-visual-chill|catmac|docoptic|hexeosis|laak|stvinmotion)\.jpg$/, max: 62, owner: "ui/discover-credits" },
  { category: "missing-media", target: /\/assets\/images\/studios\/(frantic|studio-rewind|united-visual-artists)\.jpg$/, max: 9, owner: "ui/discover-credits" },
  // ui/event-state-watch: /live/ links to #footer but the footer has no id.
  { category: "broken-fragment", page: /^live\/index\.html$/, target: /#footer$/, max: 1, owner: "ui/event-state-watch" },
  // ui/event-state-watch: live claims shown without verified live data.
  // Home strip: one "LIVE NOW".
  { category: "unverified-live", page: /^index\.html$/, target: /^LIVE NOW$/i, max: 1, owner: "ui/event-state-watch" },
  // /live/: the always-on hero badge (div.vjs-live-badge + span.vjs-live-dot +
  // "LIVE BROADCAST", and the channel-label script string), "On Air" x2,
  // span.pgrid-live-indicator, and the programme-grid script strings
  // "LIVE NOW" / "ON AIR" = 9 findings.
  { category: "unverified-live", page: /^live\/index\.html$/, target: /^(vjs-live-badge|vjs-live-dot|pgrid-live-indicator|LIVE BROADCAST|On Air|ON AIR|LIVE NOW)$/, max: 9, owner: "ui/event-state-watch" },
  // ui/partners-sponsors-footer: the footer "Live" link carries a pulsing red
  // span.vjstv-live-indicator on every page, whatever the stream state.
  { category: "unverified-live", target: /^vjstv-live-indicator$/, maxPerPage: 1, owner: "ui/partners-sponsors-footer" },
  // ui/nav-search-a11y: legacy 404 header search toggle is <a href="#" role=button>.
  // ui/partners-sponsors-footer: 404 footer "About"/"Contact" use href="#".
  { category: "dead-control", page: /^404\.html$/, target: /^#$/, max: 4, owner: "ui/nav-search-a11y + ui/partners-sponsors-footer" },
  // ui/marketplace-submissions: /submit/ consent copy links "Terms" to "#".
  { category: "dead-control", page: /^submit\/index\.html$/, target: /^#$/, max: 1, owner: "ui/marketplace-submissions" },
  // Unowned legacy vendor CSS (loaded media=print, non-blocking): sprites
  // referenced by plugins.css / revolution settings.css were never shipped.
  { category: "missing-media", page: /^assets\/(css\/plugins|revolution\/css\/settings)\.css$/, target: /^(\.\.\/images\/loading\.gif|owl\.video\.play\.webp|openhand\.cur|closedhand\.cur)$/, max: 4, owner: "unowned (legacy vendor CSS)" },
];

// Categories that fail the suite when a finding is not allowlisted. The
// image CWV heuristics and duplicate titles stay advisory (they are reported
// as diagnostics) because hundreds of template-level hits need design work.
const ENFORCED = new Set([...ERROR_CATEGORIES, "unverified-live", "dead-control", "title-empty", "css-import"]);

// Splits enforced findings into allowlisted ones and unexpected ones. Findings
// past an entry's max / maxPerPage are unexpected.
function applyAllowlist(issues, allowlist = BASELINE_ALLOWLIST) {
  const unexpected = [];
  const used = new Map(allowlist.map((e) => [e, 0]));
  const perPage = new Map();
  for (const issue of issues) {
    if (!ENFORCED.has(issue.category)) continue;
    const e = allowlist.find((x) =>
      x.category === issue.category &&
      (!x.page || x.page.test(issue.page)) &&
      (!x.target || x.target.test(issue.target || "")));
    if (!e) { unexpected.push(issue); continue; }
    const n = used.get(e) + 1;
    used.set(e, n);
    const key = `${allowlist.indexOf(e)}\u0000${issue.page}`;
    const p = (perPage.get(key) || 0) + 1;
    perPage.set(key, p);
    if ((e.max !== undefined && n > e.max) || (e.maxPerPage !== undefined && p > e.maxPerPage)) {
      unexpected.push({ ...issue, message: `${issue.message} [over the baseline cap of allowlist entry owned by ${e.owner}]` });
    }
  }
  return { unexpected, used };
}

test("applyAllowlist: page-wide entries are capped at the baseline count", () => {
  const live = (page, target, line) => ({ category: "unverified-live", page, line, target, message: `"${target}"` });
  const dead = (page, line) => ({ category: "dead-control", page, line, target: "#", message: 'href="#"' });
  const baseline = [
    live("index.html", "LIVE NOW", 453),
    ...["vjs-live-badge", "vjs-live-dot", "LIVE BROADCAST", "LIVE BROADCAST", "On Air", "On Air", "pgrid-live-indicator", "LIVE NOW", "ON AIR"].map((x, i) => live("live/index.html", x, 700 + i)),
    live("index.html", "vjstv-live-indicator", 900), live("artists/x.html", "vjstv-live-indicator", 900),
    dead("404.html", 1), dead("404.html", 2), dead("404.html", 3), dead("404.html", 4), dead("submit/index.html", 5),
  ];
  assert.deepEqual(applyAllowlist(baseline).unexpected, []);
  // The reviewer's mutation: a new "ON AIR" badge on / and /live/, and a new
  // href="#" on /submit/ and /404.html. All four must now fail.
  const extra = [live("index.html", "ON AIR", 10), live("live/index.html", "ON AIR", 10), dead("submit/index.html", 9), dead("404.html", 9)];
  const { unexpected } = applyAllowlist([...baseline, ...extra]);
  assert.equal(unexpected.length, 4, JSON.stringify(unexpected, null, 1));
  // A second footer live dot on one page fails; one per new page does not.
  assert.equal(applyAllowlist([...baseline, live("artists/x.html", "vjstv-live-indicator", 901)]).unexpected.length, 1);
  assert.equal(applyAllowlist([...baseline, live("artists/new.html", "vjstv-live-indicator", 900)]).unexpected.length, 0);
  // Advisory categories never fail.
  assert.equal(applyAllowlist([{ category: "img-not-lazy", page: "a.html", target: "/x.jpg", message: "" }]).unexpected.length, 0);
});

test("whole-site integrity of the Jekyll build", (t) => {
  const explicit = !!process.env.SITE_DIR || !!process.env.CI;
  const siteDir = process.env.SITE_DIR || join(ROOT, "_site");
  if (!existsSync(join(siteDir, "index.html"))) {
    if (explicit) assert.fail(`no build at ${siteDir}`);
    t.skip(`no build at ${siteDir}; run bundle exec jekyll build`);
    return;
  }
  const { missing, total } = missingCollectionOutputs(siteDir);
  const skip = staleSkipReason({ explicit, trackedSnapshot: !explicit && isTrackedSnapshot(siteDir), missing, total });
  if (skip) {
    t.skip(skip);
    return;
  }
  assert.deepEqual(missing, [], `${missing.length}/${total} collection documents have no output page in ${siteDir}`);

  const r = checkSite(siteDir);
  const { unexpected, used } = applyAllowlist(r.issues);
  for (const [cat, n] of Object.entries(r.summary.byCategory)) t.diagnostic(`${cat}: ${n}`);
  for (const [e, n] of used) {
    if (n === 0) t.diagnostic(`allowlist entry no longer needed (${e.category}, owner ${e.owner}): remove it`);
    else if (e.max !== undefined && n < e.max) t.diagnostic(`allowlist entry (${e.category}, owner ${e.owner}) now matches ${n} of max ${e.max}: lower max`);
  }
  const show = unexpected.slice(0, 30).map((i) => `${i.category} ${i.page}${i.line ? ":" + i.line : ""} ${i.message}`);
  assert.equal(unexpected.length, 0, `unexpected site-integrity findings:\n${show.join("\n")}`);
});
