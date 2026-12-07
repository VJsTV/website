// tests/site-integrity.test.mjs
// ---------------------------------------------------------------------------
// Regression tests for scripts/check-site.mjs plus a whole-site integrity run
// against a fresh Jekyll build.
//
//   bundle exec jekyll build && node --test 'tests/**/*.test.mjs'
//   SITE_DIR=/path/to/build node --test tests/site-integrity.test.mjs
//
// The unit tests use in-memory HTML strings and a temp directory, so they run
// without a build and without network access. The whole-site test is skipped
// (t.skip) when the build directory is missing, or when it is clearly an old
// snapshot (the repository still tracks an August 2026 _site/ that predates
// most collection documents).
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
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

// Known failures on origin/main (5ff6897, 7 Dec 2026). Each entry names the
// branch expected to fix it. When a fix lands the entry stops matching and the
// test prints a diagnostic asking for it to be removed; it never fails because
// of that. Anything NOT listed here fails the test.
const BASELINE_ALLOWLIST = [
  // ui/countries-map-list: artist and event country hubs cross-link to the
  // other collection's hub even when that country has no artists/events.
  { category: "broken-link", page: /^(artists|events)\/by-country\//, target: /^\/(artists|events)\/by-country\/[a-z0-9-]+\/$/, owner: "ui/countries-map-list" },
  // ui/discover-credits: /technology/<slug>/projects/ hubs link to
  // /artists/by-technology/<slug>/ hubs that are not generated for that slug.
  { category: "broken-link", page: /^technology\/[a-z0-9-]+\/projects\//, target: /^\/artists\/by-technology\/[a-z0-9-]+\/$/, owner: "ui/discover-credits" },
  // ui/discover-credits (directory cards + vjs-detail media fallbacks):
  // recently added artists/studios reference portrait files that were never
  // committed. Do not invent portraits; fall back or drop the image field.
  { category: "missing-media", target: /\/assets\/images\/artists\/(beeple|big-visual-chill|catmac|docoptic|hexeosis|laak|stvinmotion)\.jpg$/, owner: "ui/discover-credits" },
  { category: "missing-media", target: /\/assets\/images\/studios\/(frantic|studio-rewind|united-visual-artists)\.jpg$/, owner: "ui/discover-credits" },
  // ui/event-state-watch: /live/ links to #footer but the footer has no id.
  { category: "broken-fragment", page: /^live\/index\.html$/, target: /#footer$/, owner: "ui/event-state-watch" },
  // ui/event-state-watch: "LIVE NOW"/"ON AIR" labels on the home strip and
  // the /live/ programme grid are shown without verified live data.
  { category: "unverified-live", page: /^(index\.html|live\/index\.html)$/, owner: "ui/event-state-watch" },
  // ui/nav-search-a11y: legacy 404 header search toggle is <a href="#" role=button>.
  // ui/partners-sponsors-footer: 404 footer "About"/"Contact" use href="#".
  { category: "dead-control", page: /^404\.html$/, owner: "ui/nav-search-a11y + ui/partners-sponsors-footer" },
  // ui/marketplace-submissions: /submit/ consent copy links "Terms" to "#".
  { category: "dead-control", page: /^submit\/index\.html$/, owner: "ui/marketplace-submissions" },
  // Unowned legacy vendor CSS (loaded media=print, non-blocking): sprites
  // referenced by plugins.css / revolution settings.css were never shipped.
  { category: "missing-media", page: /^assets\/(css\/plugins|revolution\/css\/settings)\.css$/, target: /^(\.\.\/images\/loading\.gif|owl\.video\.play\.webp|openhand\.cur|closedhand\.cur)$/, owner: "unowned (legacy vendor CSS)" },
];

// Categories that fail the suite when a finding is not allowlisted. The
// image CWV heuristics and duplicate titles stay advisory (they are reported
// as diagnostics) because hundreds of template-level hits need design work.
const ENFORCED = new Set([...ERROR_CATEGORIES, "unverified-live", "dead-control", "title-empty", "css-import"]);

function allowlisted(issue) {
  return BASELINE_ALLOWLIST.find((e) =>
    e.category === issue.category &&
    (!e.page || e.page.test(issue.page)) &&
    (!e.target || e.target.test(issue.target || "")));
}

test("whole-site integrity of the Jekyll build", (t) => {
  const siteDir = process.env.SITE_DIR || join(ROOT, "_site");
  if (!existsSync(join(siteDir, "index.html"))) {
    t.skip(`no build at ${siteDir}; run bundle exec jekyll build`);
    return;
  }
  const { missing, total } = missingCollectionOutputs(siteDir);
  if (missing.length > Math.max(5, total * 0.05)) {
    t.skip(`${siteDir} is a stale snapshot (${missing.length}/${total} collection documents have no page); rebuild with bundle exec jekyll build`);
    return;
  }
  // A handful of missing documents in a fresh build means content was dropped.
  assert.deepEqual(missing, [], "collection documents without an output page");

  const r = checkSite(siteDir);
  const used = new Set();
  const unexpected = [];
  for (const issue of r.issues) {
    if (!ENFORCED.has(issue.category)) continue;
    const hit = allowlisted(issue);
    if (hit) used.add(hit);
    else unexpected.push(issue);
  }
  for (const [cat, n] of Object.entries(r.summary.byCategory)) t.diagnostic(`${cat}: ${n}`);
  for (const e of BASELINE_ALLOWLIST) {
    if (!used.has(e)) t.diagnostic(`allowlist entry no longer needed (${e.category}, owner ${e.owner}): remove it`);
  }
  const show = unexpected.slice(0, 30).map((i) => `${i.category} ${i.page}${i.line ? ":" + i.line : ""} ${i.message}`);
  assert.equal(unexpected.length, 0, `unexpected site-integrity findings:\n${show.join("\n")}`);
});
