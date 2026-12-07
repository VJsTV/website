// tests/countries.test.mjs
// ---------------------------------------------------------------------------
// Regressions for the World Map / country list (countries/index.html).
// Audit 7 Dec 2026: tiles showed "API KEY REQUIRED", markers sat on a gray
// field, and the country list counted "UK" and "United Kingdom", "España" and
// "Spain", plus "Online", "International" and "ETC.)" as separate countries.
//
// Run with:  node --test 'tests/**/*.test.mjs'
// No network. Reads source files; the built-page parity check skips when
// _site/countries/index.html is missing or predates this change.
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const geoLib = require(join(ROOT, "assets/js/vjs-geo.js"));

// ---------- minimal YAML for our own small data files ----------
function scalar(v) {
  v = v.trim();
  if (v === "") return null;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).replace(/\\"/g, '"');
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}
function splitKey(line) {
  // key may be quoted; split on the first ": " (or trailing ":") outside quotes
  const m = line.match(/^\s*("([^"]*)"|'([^']*)'|[^:]+?)\s*:(?:\s+(.*))?$/);
  if (!m) return null;
  return [m[2] ?? m[3] ?? m[1].trim(), m[4] === undefined ? "" : m[4]];
}
function flowMap(s) {
  const out = {};
  s.trim().replace(/^\{|\}$/g, "").split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).forEach(function (pair) {
    const kv = splitKey(pair);
    if (kv) out[kv[0]] = scalar(kv[1]);
  });
  return out;
}
function miniYaml(text) {
  const root = {};
  let section = null; // current top-level key whose value is a map or list
  let item = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").replace(/^#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent === 0) {
      const [k, v] = splitKey(line);
      if (v.trim().startsWith("{")) root[k] = flowMap(v);
      else if (v.trim() === "") { root[k] = null; section = k; }
      else root[k] = scalar(v);
      continue;
    }
    const body = line.trim();
    if (body.startsWith("- ")) {
      if (!Array.isArray(root[section])) root[section] = [];
      item = {};
      root[section].push(item);
      const [k, v] = splitKey(body.slice(2));
      item[k] = scalar(v);
    } else if (Array.isArray(root[section])) {
      const [k, v] = splitKey(body);
      item[k] = scalar(v);
    } else {
      if (!root[section]) root[section] = {};
      const [k, v] = splitKey(body);
      root[section][k] = scalar(v);
    }
  }
  return root;
}

const aliasesYml = miniYaml(readFileSync(join(ROOT, "_data/geo_aliases.yml"), "utf8"));
const centroids = miniYaml(readFileSync(join(ROOT, "_data/country_centroids.yml"), "utf8"));
const GEO = { aliases: aliasesYml.aliases, non_country: aliasesYml.non_country, centroids };

// ---------- content records ----------
const COLLECTIONS = { vjs: "_vjs", projects: "_projects", events: "_events", studios: "_studios", sponsors: "_sponsors" };
function frontField(fm, key) {
  const m = fm.match(new RegExp("^" + key + ":[ \\t]*(.*)$", "m"));
  if (!m) return "";
  const v = scalar(m[1].replace(/\s+#.*$/, ""));
  return v == null ? "" : String(v);
}
function loadRecords() {
  const recs = [];
  for (const [type, dir] of Object.entries(COLLECTIONS)) {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs).filter((n) => n.endsWith(".md")).sort()) {
      const text = readFileSync(join(abs, f), "utf8");
      const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
      if (!m) continue;
      if (/^published:\s*false\s*$/m.test(m[1])) continue;
      recs.push({ type, file: dir + "/" + f, country: frontField(m[1], "country"), location: frontField(m[1], "location") });
    }
  }
  return recs;
}
const RECORDS = loadRecords();
const T = geoLib.tally(RECORDS, GEO);
const COUNTRY_NAMES = Object.keys(T.countries);

// ---------- data files ----------
test("data: every alias and centroid is well-formed", function () {
  for (const [k, v] of Object.entries(GEO.aliases)) {
    assert.equal(k, k.toLowerCase().replace(/\./g, ""), "alias keys are lowercase without periods: " + k);
    assert.ok(GEO.centroids[String(v).toLowerCase()], "alias " + k + " -> " + v + " must name a centroid entry");
  }
  for (const [k, c] of Object.entries(GEO.centroids)) {
    assert.equal(k, c.name.toLowerCase(), "centroid key matches its name: " + k);
    assert.ok(c.lat >= -90 && c.lat <= 90 && c.lng >= -180 && c.lng <= 180, "valid lat/lng for " + k);
  }
  for (const bucket of Object.values(GEO.non_country)) {
    assert.ok(["online", "international", "unknown"].includes(bucket), "known bucket: " + bucket);
  }
});

// ---------- normalisation (audit: duplicates and non-countries) ----------
test("aliases merge: UK + United Kingdom -> one, España + Spain -> one, USA -> United States", function () {
  const c = (r) => geoLib.classify(r, GEO).name;
  assert.equal(c({ location: "London, UK" }), "United Kingdom");
  assert.equal(c({ location: "London, United Kingdom" }), "United Kingdom");
  assert.equal(c({ country: "UK", location: "London, UK" }), "United Kingdom");
  assert.equal(c({ location: "Zaragoza, España" }), "Spain");
  assert.equal(c({ location: "Spain" }), "Spain");
  assert.equal(c({ location: "Los Angeles, CA, USA" }), "United States");
  assert.equal(c({ country: "United States" }), "United States");
  assert.equal(c({ location: "Tilburg, Nederland" }), "Netherlands");
  assert.equal(c({ location: "Warszawa, Polska" }), "Poland");
  // In the real content
  for (const dup of ["UK", "USA", "España", "Polska", "Nederland", "UAE"]) {
    assert.ok(!COUNTRY_NAMES.includes(dup), dup + " must not be listed as its own country");
  }
  assert.ok(COUNTRY_NAMES.includes("United Kingdom"));
  assert.ok(COUNTRY_NAMES.includes("Spain"));
});

test("non-country buckets are excluded from countries", function () {
  const k = (r) => geoLib.classify(r, GEO).kind;
  assert.equal(k({ location: "Online" }), "online");
  assert.equal(k({ location: "Remote" }), "online");
  assert.equal(k({ location: "International" }), "international");
  assert.equal(k({ country: "International", location: "Online" }), "international");
  assert.equal(k({ location: "Worldwide" }), "international");
  assert.equal(k({ location: "Various / International" }), "international");
  assert.equal(k({ location: "Europe (Distributed)" }), "international");
  assert.equal(k({ location: "TBA" }), "unknown");
  assert.equal(k({ location: "N/A (Portable Demo)" }), "unknown");
  assert.equal(k({ location: "Unknown" }), "unknown");
  assert.equal(k({ location: "" }), "unknown");
  assert.equal(k({}), "unknown");
  assert.equal(k({ location: "London, UK / Berlin, Germany" }), "multi");
  assert.equal(k({ location: "Istanbul, Turkey / Global" }), "multi");
  for (const bad of ["Online", "International", "Various", "Global", "Unknown", "N/A", "TBA", "Remote", "Worldwide", "Europe"]) {
    assert.ok(!COUNTRY_NAMES.some((n) => n.toLowerCase() === bad.toLowerCase()), bad + " must never be a country");
  }
});

test('"ETC.)" and other parenthetical fragments never become a country', function () {
  const loc = "Various international venues (premiered/multiple performances worldwide, e.g., festivals like STRP, Barbican, etc.)";
  const r = geoLib.classify({ location: loc }, GEO);
  assert.equal(r.kind, "international");
  assert.equal(geoLib.classify({ location: "Some venue, etc.)" }, GEO).kind, "unknown");
  assert.equal(geoLib.classify({ location: "France (venue TBA)" }, GEO).name, "France");
  assert.equal(geoLib.classify({ location: "San Francisco, California, USA (e.g., Kilroy Realty buildings, 50 Fremont lobby)" }, GEO).name, "United States");
  for (const n of COUNTRY_NAMES) {
    assert.doesNotMatch(n, /[()\[\];.]|^etc$/i, "country names carry no punctuation fragments: " + n);
  }
});

test("venue/city is separated from the country", function () {
  assert.equal(geoLib.classify({ location: "Bains Numériques Festival, Enghien-les-Bains, France" }, GEO).place, "Bains Numériques Festival, Enghien-les-Bains");
  assert.equal(geoLib.classify({ location: "Paris, France" }, GEO).place, "Paris");
  assert.equal(geoLib.classify({ location: "Belgium" }, GEO).place, "");
  assert.equal(geoLib.classify({ country: "UK", location: "London, UK" }, GEO).place, "London");
});

test("every country in the content is canonical and has a centroid (no stray spellings)", function () {
  const names = new Set(Object.values(GEO.centroids).map((c) => c.name));
  for (const n of COUNTRY_NAMES) assert.ok(names.has(n), n + " has a centroid");
  // Records we could not place must be explicit placeholders, not unmatched countries.
  const unmatched = RECORDS.filter((r) => geoLib.classify(r, GEO).kind === "unknown")
    .map((r) => r.country || r.location)
    .filter((raw) => raw && !/^(unknown|n\/a)/i.test(raw.trim()));
  assert.deepEqual(unmatched, [], "unmatched locations need an alias or centroid: " + unmatched.join(" | "));
  assert.equal(T.total, RECORDS.length);
  const placed = Object.values(T.countries).reduce((a, c) => a + c.total, 0);
  assert.equal(placed + Object.values(T.buckets).reduce((a, b) => a + b, 0), T.total);
});

// ---------- tiles ----------
const CONFIG = readFileSync(join(ROOT, "_config.yml"), "utf8");
function mapTilesConfig() {
  const m = CONFIG.match(/^map_tiles:\s*\n((?:[ \t]+.*\n?)+)/m);
  assert.ok(m, "_config.yml defines map_tiles");
  const cfg = {};
  for (const line of m[1].split("\n")) {
    const kv = line.trim() && !line.trim().startsWith("#") ? splitKey(line) : null;
    if (kv) cfg[kv[0]] = scalar(kv[1]);
  }
  return cfg;
}

test("tile URL is keyless, https and attributed", function () {
  const cfg = mapTilesConfig();
  assert.match(cfg.url, /^https:\/\/.+\{z\}\/\{x\}\/\{y\}/);
  assert.equal(geoLib.tileUrlHasSecret(cfg.url), false, "tile URL must not carry a key/token");
  assert.doesNotMatch(cfg.url, /key|token|access|secret/i);
  assert.ok(cfg.attribution && /openstreetmap|©|&copy;/i.test(cfg.attribution), "attribution is set");
  assert.equal(geoLib.validTileConfig(cfg), true);
  // Helpers reject keyed URLs
  assert.equal(geoLib.tileUrlHasSecret("https://x.example/{z}/{x}/{y}.png?api_key=abc"), true);
  assert.equal(geoLib.tileUrlHasSecret("https://x.example/{z}/{x}/{y}.png?access_token=abc"), true);
  assert.equal(geoLib.validTileConfig({ url: cfg.url, attribution: "" }), false);
});

test("countries page has no hard-coded tile host, key, or hidden attribution", function () {
  const page = readFileSync(join(ROOT, "countries/index.html"), "utf8");
  assert.doesNotMatch(page, /basemaps\.cartocdn\.com/);
  assert.doesNotMatch(page, /api[_-]?key|access[_-]?token/i);
  assert.match(page, /site\.map_tiles/);
  assert.doesNotMatch(page, /leaflet-control-attribution\s*\{\s*display:\s*none/);
  assert.doesNotMatch(page, /unpkg\.com/, "unpkg is not allowed by the site CSP");
  // The list is rendered by Liquid before the map in reading order.
  assert.ok(page.indexOf('id="geo-index"') !== -1 && page.indexOf('id="geo-index"') < page.indexOf('id="vjs-map"'));
});

test("countries.css: no low-contrast muted text; controls use the 3:1 boundary token", function () {
  const css = readFileSync(join(ROOT, "assets/css/countries.css"), "utf8");
  const own = css.slice(css.indexOf("VJs TV — World Map"));
  assert.ok(own.length > 1000, "page section present after the vendored Leaflet CSS");
  assert.doesNotMatch(own, /#7070a0|#404040|var\(--vjs-text-muted\)/i);
  for (const sel of [".geo-jump a, .geo-btn", ".geo-index__item a", ".geo-map .leaflet-control-zoom a"]) {
    const i = own.indexOf(sel + " {");
    assert.ok(i !== -1, sel + " rule exists");
    assert.match(own.slice(i, own.indexOf("}", i)), /#6b6b8a/i, sel + " border uses #6b6b8a");
  }
  assert.match(own, /outline: 2px solid #00f9ff; outline-offset: 3px/);
  // Every url() in the stylesheet must resolve to a shipped file (no missing Leaflet images).
  const cssDir = join(ROOT, "assets/css");
  for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
    const ref = m[1];
    if (/^(#|data:|https?:)/.test(ref)) continue;
    const abs = ref.startsWith("/") ? join(ROOT, ref) : join(cssDir, ref);
    assert.ok(existsSync(abs), "countries.css url() target exists: " + ref);
  }
});

test("R16/R17: markers are named by country; Retry keeps focus on a stable element", function () {
  const page = readFileSync(join(ROOT, "countries/index.html"), "utf8");
  // R16: divIcon markers get an aria-label (Leaflet's alt applies to <img> only); the count is aria-hidden.
  assert.match(page, /getElement\(\)[\s\S]{0,80}setAttribute\('aria-label', label\)/);
  assert.match(page, /class="geo-pin" aria-hidden="true"/);
  assert.match(page, /var label = c\.name \+ ': '/);
  // R17: focus parks on the status message before the actions hide, returns to Retry on failure, to the map on success.
  assert.match(page, /id="geo-map-status-msg" tabindex="-1"/);
  const load = page.indexOf("if (retrying && focusParked()) msgEl.focus();");
  assert.ok(load !== -1 && load < page.indexOf("actionsEl.hidden = true;", load), "message focused before actions are hidden");
  assert.match(page, /settleFocus\(retryBtn\);/);
  assert.match(page, /settleFocus\(mapEl\);/);
  // ...but only if focus is still where the retry left it, and the user moving on cancels it.
  assert.match(page, /if \(focusParked\(\)\) target\.focus\(\);/);
  assert.match(page, /a === msgEl \|\| a === retryBtn/);
  assert.match(page, /addEventListener\('focusin'[\s\S]{0,120}!statusEl\.contains\(e\.target\)\) retrying = false/);
});

test("tile monitor: errors or timeout -> failed; a loaded tile -> ok", function () {
  const timers = [];
  const fakeSet = (fn) => { timers.push(fn); return timers.length; };
  const states = [];
  const m = geoLib.createTileMonitor({ errorThreshold: 3, timeoutMs: 5, setTimeout: fakeSet, clearTimeout: () => {}, onChange: (s) => states.push(s) });
  m.start();
  m.tileError(); m.tileError();
  assert.equal(m.state, "loading");
  m.tileError();
  assert.equal(m.state, "failed");
  assert.equal(m.reason, "errors");

  const m2 = geoLib.createTileMonitor({ setTimeout: fakeSet, clearTimeout: () => {} });
  m2.start();
  timers[timers.length - 1]();
  assert.equal(m2.state, "failed");
  assert.equal(m2.reason, "timeout");

  const m3 = geoLib.createTileMonitor({ setTimeout: fakeSet, clearTimeout: () => {} });
  m3.start(); m3.tileError(); m3.tileLoaded(); m3.tileError(); m3.tileError(); m3.tileError();
  assert.equal(m3.state, "ok", "errors after tiles loaded do not flip to failed");
  m3.start();
  assert.equal(m3.state, "loading", "retry restarts the monitor");
});

// ---------- built page parity (skips without a fresh build) ----------
test("built page lists the same countries and counts as the rules", function (t) {
  const built = join(ROOT, "_site/countries/index.html");
  if (!existsSync(built)) return t.skip("_site/countries/index.html not built");
  const html = readFileSync(built, "utf8");
  if (html.indexOf('id="geo-index"') === -1) return t.skip("_site is stale (built before this change)");
  const items = [...html.matchAll(/<li class="geo-index__item"[^>]*data-country="([^"]+)"[^>]*data-total="(\d+)"/g)]
    .map((m) => [m[1].replace(/&amp;/g, "&"), Number(m[2])]);
  const expected = Object.entries(T.countries).map(([n, c]) => [n, c.total]);
  assert.deepEqual(new Map(items), new Map(expected));
  assert.doesNotMatch(html, /data-country="(UK|USA|España|Online|International|ETC\.\))"/i);
  for (const [kind, n] of Object.entries(T.buckets)) {
    const m = html.match(new RegExp('data-bucket="' + kind + '"[^>]*data-total="(\\d+)"'));
    if (n === 0) continue;
    assert.ok(m, "bucket " + kind + " rendered");
    assert.equal(Number(m[1]), n, "bucket " + kind + " count");
  }
});
