// tests/nav-search.test.mjs
// ---------------------------------------------------------------------------
// Regressions for the 7 Dec 2026 shell / navigation / search audit:
//   - hamburger had no accessible name / expanded state, Close was a glyph
//   - desktop nav showed 13 competing destinations; home counts unlabeled
//   - /search/?query=TouchDesigner (from the mobile drawer) opened empty
//   - no persistent search/filter state, no type labels, no announcements
//   - #7070a0 muted text below 4.5:1; focus outlines suppressed
// Source-level checks run everywhere; checks against the built site skip
// when _site is missing. No network.
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");
const require = createRequire(import.meta.url);
const S = require(path.join(ROOT, "assets/js/vjs-search.js"));

const NAV = read("_includes/layouts/nav/nav-3.html");
const SCRIPTS = read("assets/js/scripts.js");
const SEARCH_PAGE = read("search/index.html");
const CSS = read("assets/css/vjstv.css");
const A11Y = read("assets/css/a11y.css");

function tagWith(html, cls) {
  const re = new RegExp(`<button[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, "s");
  const m = html.match(re);
  assert.ok(m, `no <button> with class ${cls}`);
  return m[0];
}

// ---------- mobile menu ----------
test("hamburger is a named button with aria-expanded and aria-controls", () => {
  const btn = tagWith(NAV, "vjs-hamburger");
  assert.match(btn, /type="button"/);
  assert.match(btn, /aria-label="(Menu|Open menu)"/);
  assert.match(btn, /aria-expanded="false"/);
  const ctl = btn.match(/aria-controls="([^"]+)"/);
  assert.ok(ctl, "aria-controls missing");
  assert.match(NAV, new RegExp(`id="${ctl[1]}"`), "aria-controls target missing");
});

test("drawer close button has visible text, not just a glyph", () => {
  const m = NAV.match(/<button[^>]*offcanvas-nav-close[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(m);
  const text = m[1].replace(/<span aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, "").trim();
  assert.equal(text, "Close menu");
});

test("drawer search submits ?q= to /search/ with a real label", () => {
  const form = NAV.match(/<form[^>]*vjs-mobile-drawer-search[\s\S]*?<\/form>/)[0];
  assert.match(form, /action="\/search\/"/);
  assert.match(form, /name="q"/);
  assert.match(form, /<label for="vjs-drawer-search-input"/);
});

test("drawer script: dialog semantics, aria-expanded sync, Escape, Tab trap, focus return", () => {
  assert.match(SCRIPTS, /setAttribute\('role', 'dialog'\)/);
  assert.match(SCRIPTS, /setAttribute\('aria-modal', 'true'\)/);
  assert.match(SCRIPTS, /setAttribute\('aria-expanded', 'true'\)/);
  assert.match(SCRIPTS, /setAttribute\('aria-expanded', 'false'\)/);
  assert.match(SCRIPTS, /e\.key === 'Escape'/);
  assert.match(SCRIPTS, /e\.key !== 'Tab'/);
  assert.match(SCRIPTS, /d\.toggle\.focus\(\)/);
  // Headhesive clone must not duplicate ids (aria-controls would resolve to it)
  assert.match(SCRIPTS, /banner--clone[\s\S]{0,200}removeAttr\("id"\)/);
});

// ---------- desktop nav ----------
test("desktop nav has exactly five groups: Watch, Discover, Events, Marketplace, Connect", () => {
  const ul = NAV.match(/<ul class="navbar-nav ms-auto vjs-desktop-nav[\s\S]*?\n      <\/ul>/)[0];
  const top = [...ul.matchAll(/<li class="nav-item[^"]*">\s*<(?:a|button)[^>]*>\s*([A-Za-z]+)/g)].map((m) => m[1]);
  assert.deepEqual(top, ["Watch", "Discover", "Events", "Marketplace", "Connect"]);
  for (const id of ["vjs-nav-discover", "vjs-nav-connect"]) {
    assert.match(ul, new RegExp(`aria-expanded="false" aria-controls="${id}" data-vjs-disclosure`));
    assert.match(ul, new RegExp(`id="${id}" hidden`));
  }
  // Search is a separate control
  assert.match(NAV, /class="vjs-search-link" href="\/search\/"/);
});

test("every previous main-menu route stays reachable from the shell", () => {
  const routes = ["/live", "/artists", "/projects", "/events", "/studios", "/technology", "/sponsors", "/partners", "/marketplace", "/submit", "/countries"];
  // Connect offers both submission deep links
  assert.match(NAV, /Submit a project\|\/submit\/\?type=project/);
  assert.match(NAV, /Submit a loop pack\|\/submit\/\?type=pack/);
  for (const r of routes) assert.ok(NAV.includes(`|${r}`) || NAV.includes(`href="${r}"`), `missing ${r}`);
  // anything else in navigation.yml (e.g. Magazine) is appended to Connect
  assert.match(NAV, /site\.data\.navigation\.main_menu[\s\S]*?unless vjs_placed_urls contains menu\.url/);
  assert.match(NAV, /href="\/search\/"/);
});

test("drawer shows the same five groups", () => {
  const drawer = NAV.match(/vjs-drawer-groups[\s\S]*?\n      <\/div>/)[0];
  for (const g of ["Watch", "Discover", "Events", "Marketplace", "Connect"]) assert.ok(drawer.includes(g), g);
});

// ---------- search page ----------
test("search page reads ?q= and legacy ?query= plus ?type=", () => {
  assert.deepEqual(S.parseState("?query=TouchDesigner"), { q: "TouchDesigner", type: "all" });
  assert.deepEqual(S.parseState("?q=TouchDesigner&type=technology"), { q: "TouchDesigner", type: "technology" });
  assert.deepEqual(S.parseState("?q=Berlin&category=Artists"), { q: "Berlin", type: "artist" });
  assert.deepEqual(S.parseState("?q=&query=Berlin"), { q: "Berlin", type: "all" });
  assert.deepEqual(S.parseState("?q=x&type=bogus"), { q: "x", type: "all" });
  assert.match(SEARCH_PAGE, /S\.parseState\(location\.search\)/);
});

test("state is written back with replaceState in canonical form", () => {
  assert.equal(S.buildQueryString({ q: "TouchDesigner", type: "technology" }), "?q=TouchDesigner&type=technology");
  assert.equal(S.buildQueryString({ q: "", type: "all" }), "");
  assert.match(SEARCH_PAGE, /history\.replaceState\(/);
  assert.match(SEARCH_PAGE, /scrollY/);
});

test("search page a11y hooks: aria-live count, aria-pressed filters, type labels, title, states", () => {
  assert.match(SEARCH_PAGE, /role="status" aria-live="polite"/);
  const filters = [...SEARCH_PAGE.matchAll(/<button[^>]*data-cat-filter="[^"]+"[^>]*>/g)];
  assert.equal(filters.length, 6);
  for (const f of filters) assert.match(f[0], /aria-pressed="(true|false)"/);
  assert.match(SEARCH_PAGE, /vjs-search-type--/);
  assert.match(SEARCH_PAGE, /document\.title = S\.pageTitle/);
  assert.match(SEARCH_PAGE, /<label for="vjs-search"/);
  // loading / error / empty / no-results states
  assert.match(SEARCH_PAGE, /aria-busy/);
  assert.match(SEARCH_PAGE, /Loading results&hellip;/);
  assert.match(SEARCH_PAGE, /id="vjs-search-retry"/);
  assert.match(SEARCH_PAGE, /id="vjs-search-prompt"/);
  assert.match(SEARCH_PAGE, /id="vjs-no-results-clear">Clear search/);
  assert.match(SEARCH_PAGE, /Browse Discover/);
  assert.match(SEARCH_PAGE, /fetch\(INDEX_URL/);
  assert.equal(S.pageTitle("Search - VJs TV", "TouchDesigner"), "“TouchDesigner” — Search - VJs TV");
});

test("search() filters, counts per type, folds accents and ranks title hits first", () => {
  const items = [
    { type: "artist", title: "VJ A", tags: "TouchDesigner, Resolume" },
    { type: "event", title: "Fest", desc: "uses touchdesigner", location: "Montréal, Canada" },
    { type: "technology", title: "TouchDesigner", desc: "node based" },
    { type: "studio", title: "Other" },
  ];
  const all = S.search(items, "TouchDesigner", "all");
  assert.equal(all.results.length, 3);
  assert.equal(all.results[0].title, "TouchDesigner");
  assert.deepEqual([all.counts.artist, all.counts.event, all.counts.technology, all.counts.studio], [1, 1, 1, 0]);
  assert.equal(S.search(items, "TouchDesigner", "technology").results.length, 1);
  assert.equal(S.search(items, "montreal", "all").results.length, 1);
  assert.equal(S.search(items, "", "all").results.length, 0);
  assert.equal(S.describe(1, "x", "technology"), "1 result for “x” in Technology.");
  assert.equal(S.describe(0, "x", "all"), "No results for “x”.");
});

test("built index: ?q=TouchDesigner gives the same set from URL or typing; Technology narrows to 1", (t) => {
  const p = path.join(ROOT, "_site/search.json");
  if (!existsSync(p)) return t.skip("_site not built");
  const items = JSON.parse(readFileSync(p, "utf8"));
  const fromUrl = S.parseState("?query=TouchDesigner");
  const viaUrl = S.search(items, fromUrl.q, fromUrl.type).results.map((x) => x.url);
  const typed = S.search(items, "TouchDesigner", "all").results.map((x) => x.url);
  assert.ok(viaUrl.length > 0);
  assert.deepEqual(viaUrl, typed);
  assert.equal(S.search(items, "TouchDesigner", "technology").results.length, 1);
});

// ---------- contrast / focus / motion ----------
function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("--vjs-text-muted passes 4.5:1 on #050505 and #111120", () => {
  const v = CSS.match(/--vjs-text-muted:\s*(#[0-9a-fA-F]{6})/)[1];
  assert.notEqual(v.toLowerCase(), "#7070a0");
  assert.ok(ratio(v, "#050505") >= 4.5, `${v} on #050505`);
  assert.ok(ratio(v, "#111120") >= 4.5, `${v} on #111120`);
});

test("nav and search-page placeholders pass 4.5:1 (no translucent white)", () => {
  const drawer = CSS.match(/\.vjs-mobile-drawer-search input\[type="search"\]::placeholder \{\s*color: (#[0-9a-f]{6});/i);
  assert.ok(drawer, "drawer placeholder must be a solid colour");
  const shell = A11Y.match(/\.vjs-mobile-drawer-search input\[type="search"\]::placeholder,\s*\.vjs-shell-nav input::placeholder,\s*\.search-dropdown input::placeholder \{ color: (#[0-9a-f]{6}) !important;/i);
  assert.ok(shell, "shell placeholder override missing");
  const page = SEARCH_PAGE.match(/\.vjs-search-input::placeholder \{ color: (#[0-9a-f]{6}); \}/i);
  assert.ok(page, "search page placeholder colour missing");
  for (const c of [drawer[1], shell[1], page[1]]) {
    assert.equal(c.toLowerCase(), "#a3a3c8");
    assert.ok(ratio(c, "#050505") >= 4.5 && ratio(c, "#111120") >= 4.5, c);
  }
});

test("focus outlines are not suppressed in nav/search rules", () => {
  const searchInput = CSS.match(/\.vjs-search-input \{[\s\S]*?\}/)[0];
  assert.doesNotMatch(searchInput, /outline:\s*none/);
  const searchFocus = CSS.match(/\.vjs-search-input:focus \{[\s\S]*?\}/)[0];
  assert.match(searchFocus, /outline: 2px solid var\(--vjs-cyan\)/);
  const drawerInput = CSS.match(/\.vjs-mobile-drawer-search input\[type="search"\] \{[\s\S]*?\}/)[0];
  assert.doesNotMatch(drawerInput, /outline:\s*none/);
  // style.css's global `button:focus { outline: none !important }` is overridden
  assert.match(A11Y, /button:focus-visible,[\s\S]*?outline: 2px solid #00f9ff !important/);
  assert.match(read("_includes/core/styles/styles.html"), /style\.css[^\n]*\n<link[^>]*a11y\.css/);
});

test("site-wide form baseline: readable labels, bordered fields, keyboard focus ring", () => {
  // labels: style.css #404040 (~2:1) is overridden with a >= 4.5:1 colour
  const label = A11Y.match(/label:not\(\.custom-control-label\) \{ color: (#[0-9a-f]{6}); \}/i);
  assert.ok(label, "label colour override missing");
  assert.ok(ratio(label[1], "#050505") >= 4.5 && ratio(label[1], "#111120") >= 4.5);
  // field boundary >= 3:1 (WCAG 1.4.11) on vjs + bootstrap form controls
  const border = A11Y.match(/input\.vjs-form-input,[\s\S]*?textarea\.form-control \{\s*border: 1px solid (#[0-9a-f]{6});/i);
  assert.ok(border, "form field border rule missing");
  assert.ok(ratio(border[1], "#050505") >= 3, `${border[1]} boundary contrast`);
  // keyboard focus ring for every focusable kind, !important to beat style.css
  const ring = A11Y.match(/a:focus-visible,\s*button:focus-visible,\s*input:focus-visible,\s*select:focus-visible,\s*textarea:focus-visible,[\s\S]*?\[tabindex\][^{]*\{\s*outline: 2px solid #00f9ff !important;\s*outline-offset: 3px !important;/);
  assert.ok(ring, "global :focus-visible ring missing");
  // mouse :focus is left alone (no global :focus override in a11y.css)
  assert.doesNotMatch(A11Y, /(^|\n)\s*:focus \{/);
  // vjstv.css no longer suppresses the outline on .vjs-form-input
  const vjsInput = CSS.match(/\.vjs-form-input, \.vjs-form-textarea \{[\s\S]*?\}/)[0];
  assert.doesNotMatch(vjsInput, /outline:\s*none/);
});

test("skip link becomes visible on focus: fixed top-left, above header, 44px, cyan on black", () => {
  assert.match(read("_layouts/default.html"), /<a href="#main-content" class="skip-to-content">/);
  const base = A11Y.match(/a\.skip-to-content \{[\s\S]*?\}/)[0];
  assert.match(base, /position: fixed !important;/);
  assert.match(base, /top: 8px !important;/);
  assert.match(base, /left: 8px !important;/);
  assert.match(base, /min-height: 44px;/);
  assert.match(base, /transition: none !important;/);
  const z = Number(base.match(/z-index: (\d+)/)[1]);
  assert.ok(z > 9999999, "must sit above the sticky header (9999) and preloader (9999999)");
  assert.match(base, /transform: translateY\(-300%\);/); // hidden until focused
  const shown = A11Y.match(/a\.skip-to-content:focus,\s*a\.skip-to-content:focus-visible \{[\s\S]*?\}/)[0];
  assert.match(shown, /transform: none;/);
  assert.match(shown, /color: #00f9ff !important;/);
  assert.match(shown, /background: #050505 !important;/);
  assert.ok(ratio("#00f9ff", "#050505") >= 4.5);
});

// ---------- pre-push review findings ----------
test("R0: [hidden] beats the search page's !important display rules", () => {
  assert.match(SEARCH_PAGE, /\.vjs-search-page \[hidden\],\s*\.vjs-search-page \.vjs-filter-btn\[hidden\] \{ display: none !important; \}/);
});

test("R1: current-page detection is by path segment, never substring", () => {
  assert.doesNotMatch(NAV, /vjs_path contains|page\.url contains/);
  assert.match(NAV, /vjs_section = "\/" \| append: vjs_segs\[1\]/);
  const cur = read("_includes/layouts/nav/_current.html");
  assert.match(cur, /aria-current="page"/);
  assert.match(cur, /elsif _c_sec == _c_raw %\} aria-current="true"/);
  assert.match(cur, /unless _c_raw contains "\?"/); // query links never claim current
  for (const p of ["/live", "/events", "/marketplace", "/search"]) {
    assert.match(NAV, new RegExp(`_current\\.html path="${p}"`));
  }
});

test("R1 (built site): no page marks more than one nav link as the current page", (t) => {
  const root = path.join(ROOT, "_site");
  if (!existsSync(root)) return t.skip("_site not built");
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".html")) files.push(p); } };
  walk(root);
  let withShell = 0; const bad = [];
  for (const f of files) {
    const html = readFileSync(f, "utf8");
    const nav = (html.match(/<nav[^>]*vjs-shell-nav[\s\S]*?<\/nav>/) || [""])[0];
    if (!nav) continue;
    withShell++;
    const rel = path.relative(root, f);
    if ((nav.match(/aria-current="page"/g) || []).length > 1) bad.push(rel + " (>1 current)");
    if (/href="\/live"[^>]*aria-current/.test(nav) && !rel.startsWith("live" + path.sep)) bad.push(rel + " (Watch marked)");
  }
  if (!withShell) return t.skip("_site predates this nav (tracked build); run jekyll build");
  assert.deepEqual(bad, []);
});

test("R2: drawer search input fills the row; submit is a 44px named icon button", () => {
  assert.match(NAV, /<button type="submit" class="vjs-drawer-search-submit" aria-label="Search"><svg aria-hidden="true"/);
  assert.match(A11Y, /\.vjs-mobile-drawer-search input\[type="search"\] \{\s*flex: 1 1 auto !important;\s*width: auto !important;\s*min-width: 0 !important;/);
  assert.match(A11Y, /\.vjs-drawer-search-submit \{\s*flex: 0 0 44px;\s*width: 44px;/);
});

test("R3: Search/menu block follows the desktop nav in DOM order", () => {
  const collapse = NAV.indexOf('<div class="navbar-collapse offcanvas-nav"');
  const other = NAV.indexOf('<div class="navbar-other');
  assert.ok(collapse > 0 && other > collapse, "navbar-other must come after the collapse");
});

test("R-N1: closed off-canvas panels cannot widen the document", () => {
  assert.match(A11Y, /\.offcanvas-info:not\(\.open\) \{ visibility: hidden; \}/);
  assert.match(A11Y, /\.navbar-collapse\.offcanvas-nav:not\(\.open\) \{ display: none !important; \}/);
  assert.doesNotMatch(NAV, /_offcanvas-info\.html/);
});

test("R-N4: focus kept clear of sticky header and bottom nav (measured, not hard-coded)", () => {
  assert.match(A11Y, /html \{ scroll-padding-top: calc\(var\(--vjs-top-bar, 44px\) \+ 16px\); \}/);
  assert.match(A11Y, /html \{ scroll-padding-bottom: calc\(var\(--vjs-bottom-bar, 72px\) \+ 16px\); \}/);
  assert.match(SCRIPTS, /setProperty\('--vjs-bottom-bar'/);
  assert.match(SCRIPTS, /document\.addEventListener\('focusin'/);
  assert.match(SCRIPTS, /matches\(':focus-visible'\)/);
  assert.match(SCRIPTS, /behavior: 'instant'/); // no smooth animation (reduced-motion safe)
});

test("V1: focus guard never scrolls an element under the header (header branch clamped <= 0)", () => {
  const branch = SCRIPTS.match(/if \(r\.top < b\.top\) \{[\s\S]*?\} else if \(r\.bottom > barTop\)/)[0];
  assert.match(branch, /dy = Math\.min\(dy, 0\);/);
  assert.match(branch, /\(r\.height \+ gap <= barTop - b\.top\) \? r\.top - b\.top - gap : r\.top - b\.top/);
  assert.doesNotMatch(branch, /r\.bottom - barTop/); // the old positive term is gone
});

test("V2: end-of-page room so the last footer links clear the fixed bottom nav", () => {
  assert.match(A11Y, /\.content-wrapper::after \{\s*content: "";\s*display: block;\s*height: var\(--vjs-end-spacer, 0px\);/);
  assert.match(SCRIPTS, /function vjsEndSpacer\(b\)/);
  assert.match(SCRIPTS, /setProperty\('--vjs-end-spacer', '0px'\)/); // none when the bottom nav is hidden
  assert.match(SCRIPTS, /Math\.ceil\(b\.bottom \+ 16 - slack\)/);   // only the shortfall
  assert.match(A11Y, /\.vjs-live-strip \.vjs-strip-stat \{ line-height: 28px !important; \}/);
});

test("R32/R33: root/layout rules from async style.css are available at first paint, same values", () => {
  const styleCss = read("assets/css/style.css");
  const general = styleCss.slice(styleCss.indexOf("02. GENERAL"));
  const pick = (src, re) => (src.match(re) || [])[1];
  assert.equal(pick(general, /html \{\s*font-size: (\d+px);/), "20px");
  assert.match(CSS, /html \{ font-size: 20px; \}/);
  assert.match(CSS, /body \{ font-size: 0\.8rem; \}/);
  assert.match(CSS, /body, li, address \{ line-height: 1\.4rem; \}/);
  assert.match(general, /body \{[\s\S]*?font-size: 0\.8rem;/);
  assert.match(general, /body,\s*li,\s*address \{\s*line-height: 1\.4rem;/);
  // vjstv.css (render-blocking) is linked before style.css, so style.css still wins ties
  const styles = read("_includes/core/styles/styles.html");
  const vj = styles.indexOf('href="{{relative_url}}/assets/css/vjstv.css');
  const st = styles.indexOf('href="{{relative_url}}/assets/css/style.css');
  assert.ok(vj > 0 && st > vj);
  assert.match(styles, /assets\/css\/style\.css" media="print" onload="this\.media='all'"/); // load strategy unchanged
});

test("R-N5: 404 uses the shared shell with a recovery block and no dead links", () => {
  const p = read("404.html");
  assert.match(p, /^---[\s\S]*?\nlayout: default\n[\s\S]*?\npermalink: \/404\.html\n[\s\S]*?---/);
  assert.doesNotMatch(p, /layout: page/);
  assert.match(p, /\{% include layouts\/nav\/nav-3\.html/);
  assert.match(p, /\{% include vjstv-footer\.html %\}/);
  assert.match(p, /<h1[^>]*>Page not found<\/h1>/);
  assert.match(p, /<form[^>]*action="\/search\/" method="get"/);
  assert.match(p, /<input type="search" id="vjs-404-query" name="query" value=""/); // empty without JS
  assert.match(p, /<label for="vjs-404-query"/);
  for (const href of ["/", "/live", "/events", "/artists", "/projects", "/submit"]) assert.match(p, new RegExp(`<a href="${href.replace("/", "\\/")}">`));
  assert.doesNotMatch(p, /href="#"/);
  assert.match(p, /replace\(\/\[-_\+\]\+\/g, ' '\)/); // hyphens -> spaces
  assert.match(read("_includes/core/head/meta-seo-tags.html"), /page\.url == "\/404\.html"[\s\S]{0,80}noindex/);
});

test("Watch is not shown as permanently live (no red square on the nav item)", () => {
  assert.match(NAV, /href="\/live"[^>]*>Watch<\/a>/);
  assert.doesNotMatch(NAV, />\s*Live\s*</);
  const before = CSS.match(/\.navbar \.nav-link\[href="\/live"\]::before \{[\s\S]*?\}/)[0];
  assert.match(before, /content: none;/);
  assert.doesNotMatch(before, /live-blink|#e81717/);
});

test("footer bar wraps so it cannot force horizontal scroll (768px regression)", () => {
  assert.match(A11Y, /\.vjstv-footer-bar \{ flex-wrap: wrap;/);
});

test("reduced motion is honoured for the shell and sticky header does not obscure focus", () => {
  assert.match(A11Y, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.vjs-loader-bar-fill \{ animation: none !important; \}/);
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*html \{ scroll-behavior: auto !important; \}/);
  assert.match(A11Y, /scroll-padding-top:/);
});

test("package.json test script works on Node 22", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts.test, "node --test 'tests/**/*.test.mjs'");
});

test("end spacer never transitions (reduced-motion re-measure must not double it)", () => {
  const css = readFileSync(new URL("../assets/css/a11y.css", import.meta.url), "utf8");
  const rule = css.match(/\.content-wrapper::after\s*\{[^}]*\}/);
  assert.ok(rule, ".content-wrapper::after rule exists");
  assert.match(rule[0], /transition:\s*none\s*!important/);
});
