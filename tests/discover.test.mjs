// tests/discover.test.mjs
// ---------------------------------------------------------------------------
// Regressions for the Discover directories (artists / projects / studios /
// technology): facet alias data, the shared facet helpers in
// assets/js/vjs-facets.js, portrait fallbacks, credits links and the booking
// drawer markup. Source-level checks run everywhere; checks against the
// built site skip when _site/ is missing.
//
// Run with:  node --test tests/discover.test.mjs
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const F = require("../assets/js/vjs-facets.js");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

// ---------- tiny parsers (no YAML dependency) ----------

// _data/facet_aliases.yml is kept in a deliberately flat format so it can be
// parsed here without a YAML library. Every non-blank, non-comment line must
// match one of these shapes.
function parseAliases(text) {
  const out = {};
  let group = null;
  text.split("\n").forEach((line, i) => {
    if (!line.trim() || /^\s*#/.test(line)) return;
    let m;
    if ((m = line.match(/^([a-z_]+):\s*(\d+)\s*$/))) { out[m[1]] = Number(m[2]); group = null; return; }
    if ((m = line.match(/^([a-z_]+):\s*$/))) { group = m[1]; return; }
    if (group && (m = line.match(/^  - "([^"\\]*)"\s*$/))) { (out[group] ||= []).push(m[1]); return; }
    if (group && (m = line.match(/^  "([^"\\]*)": "([^"\\]*)"\s*$/))) {
      const g = (out[group] ||= {});
      assert.ok(!(m[1] in g), `duplicate key "${m[1]}" in ${group} (line ${i + 1})`);
      g[m[1]] = m[2];
      return;
    }
    assert.fail(`facet_aliases.yml line ${i + 1} is not in the flat format: ${line}`);
  });
  return out;
}

function frontMatter(file) {
  const txt = fs.readFileSync(file, "utf8");
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : "";
}
const unq = (s) => s.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
function fmScalar(y, key) {
  const m = y.match(new RegExp("^" + key + ":[ \\t]*(.*)$", "m"));
  return m ? unq(m[1]) : null;
}
function fmList(y, key) {
  const m = y.match(new RegExp("^" + key + ":[ \\t]*(.*)$", "m"));
  if (!m) return [];
  const rest = m[1].trim();
  if (rest.startsWith("[")) return rest.slice(1, -1).split(",").map(unq).filter(Boolean);
  if (rest) return [unq(rest)];
  const out = [];
  for (const l of y.slice(m.index + m[0].length).split("\n").slice(1)) {
    const mm = l.match(/^\s+-\s+(.*)$/);
    if (mm) out.push(unq(mm[1]));
    else if (l.trim() === "") continue;
    else break;
  }
  return out;
}
const collection = (dir) =>
  fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".md"))
    .map((f) => ({ file: f, y: frontMatter(path.join(ROOT, dir, f)) }));

const ALIASES = parseAliases(read("_data/facet_aliases.yml"));
const GROUPS = ["tools", "styles", "project_types", "studio_types", "places", "tech_categories", "entities"];
const uniqCI = (arr) => [...new Map(arr.map((v) => [v.toLowerCase(), v])).values()];

// ---------- alias map sanity ----------

test("facet_aliases.yml parses and has the expected groups", () => {
  assert.equal(typeof ALIASES.max_label_length, "number");
  assert.ok(Array.isArray(ALIASES.drop));
  for (const g of GROUPS.concat(["technology_records"])) assert.equal(typeof ALIASES[g], "object", g);
});

test("no canonical value is N/A / None / empty, and keys are lower-case", () => {
  const banned = new Set(["n/a", "na", "none", "unknown", "", "null"]);
  for (const g of GROUPS) {
    for (const [k, v] of Object.entries(ALIASES[g])) {
      assert.equal(k, k.toLowerCase().trim(), `${g}: key "${k}" must be lower-case`);
      if (v === "-") continue; // explicit drop
      for (const part of v.split("|")) {
        assert.ok(!banned.has(part.trim().toLowerCase()), `${g}: "${k}" maps to "${part}"`);
        assert.ok(part.trim().length > 0 && part.trim().length <= ALIASES.max_label_length, `${g}: label "${part}" length`);
      }
      assert.ok(!ALIASES.drop.includes(k), `${g}: "${k}" is both dropped and mapped`);
    }
  }
});

test("canonical labels have one spelling per group (no case-variant duplicates)", () => {
  for (const g of GROUPS) {
    const labels = Object.values(ALIASES[g]).flatMap((v) => (v === "-" ? [] : v.split("|")));
    const byLower = new Map();
    for (const l of labels) {
      const prev = byLower.get(l.toLowerCase());
      assert.ok(!prev || prev === l, `${g}: "${prev}" vs "${l}"`);
      byLower.set(l.toLowerCase(), l);
    }
  }
});

test("aliases merge vendor variants but keep specialist tools distinct", () => {
  const c = (v) => F.canonicalise(v, ALIASES, "tools");
  for (const v of ["Resolume", "Resolume Arena", "resolume avenue", "RESOLUME ARENA"]) assert.deepEqual(c(v), ["Resolume"]);
  assert.deepEqual(c("Notch"), ["Notch"]);
  assert.deepEqual(c("TouchDesigner"), ["TouchDesigner"]);
  assert.notDeepEqual(c("Notch"), c("TouchDesigner"));
  assert.deepEqual(c("Resolume Wire"), ["Resolume Wire"]);
  assert.deepEqual(c("Ableton Live (Sound Triggering)"), ["Ableton Live"]);
  assert.deepEqual(c("VJ Software (VDMX, Resolume)"), ["VDMX", "Resolume"]);
  // speculative prose does not invent a specific tool
  assert.deepEqual(c("Custom Software (likely Max/MSP or proprietary code)"), ["Custom software"]);
  for (const v of ["N/A", "none", "", "  "]) assert.deepEqual(c(v), []);
  // prose over the limit is dropped from facets
  assert.deepEqual(c("An extremely long descriptive sentence about the rig that is not a tool"), []);
});

test("places reduce locations to countries and drop placeholders", () => {
  const p = (v) => F.canonicalise(v, ALIASES, "places", { place: true });
  assert.deepEqual(p("Tokyo, Japan"), ["Japan"]);
  assert.deepEqual(p("London, UK / Berlin, Germany"), ["United Kingdom", "Germany"]);
  assert.deepEqual(p("N/A (Studio / Digital Work)"), []);
  assert.deepEqual(p("Various international venues (e.g., dome projections at festivals)"), ["International"]);
  assert.deepEqual(p("San Francisco, California, USA (e.g., Kilroy Realty buildings, 50 Fremont lobby)"), ["United States"]);
  assert.deepEqual(p("Europe (Distributed)"), ["International"]);
  assert.deepEqual(p("Warszawa, Polska"), ["Poland"]);
});

// Canonical country names shared with ui/countries-map-list (_data/country_centroids.yml +
// _data/geo_aliases.yml). Embedded because those files live on that branch.
const CENTROID_COUNTRIES = new Set(["Australia", "Austria", "Belgium", "Brazil", "Canada", "China", "Czech Republic",
  "Finland", "France", "Germany", "Greece", "India", "Indonesia", "Italy", "Japan", "Mexico", "Netherlands", "Poland",
  "Russia", "South Africa", "South Korea", "Spain", "Switzerland", "Taiwan", "Turkey", "United Arab Emirates",
  "United Kingdom", "United States"]);
const NON_COUNTRY_BUCKETS = new Set(["International", "Online"]);

test("every places target, and every country option the data produces, uses the shared country names", () => {
  for (const [k, v] of Object.entries(ALIASES.places)) {
    assert.ok(CENTROID_COUNTRIES.has(v) || NON_COUNTRY_BUCKETS.has(v), `places: "${k}" -> "${v}" is not a shared country name or bucket`);
  }
  const labels = new Set([
    ...vjs.flatMap((r) => F.canonicaliseAll([fmScalar(r.y, "country") || fmScalar(r.y, "location")], ALIASES, "places", { place: true })),
    ...projects.flatMap((r) => F.canonicaliseAll([fmScalar(r.y, "location")], ALIASES, "places", { place: true })),
    ...studios.flatMap((r) => F.canonicaliseAll([fmScalar(r.y, "location")], ALIASES, "places", { place: true })),
  ]);
  for (const l of labels) assert.ok(CENTROID_COUNTRIES.has(l) || NON_COUNTRY_BUCKETS.has(l), `country option "${l}"`);
  assert.ok(!labels.has("USA") && labels.has("United States"));
});

// ---------- real data: before/after option counts ----------

const vjs = collection("_vjs"), projects = collection("_projects"), studios = collection("_studios");
function facetCounts() {
  const all = (recs, fn) => recs.flatMap(fn);
  const raw = {
    artistStyle: uniqCI(all(vjs, (r) => (fmScalar(r.y, "visual_style") || "").split(", ").filter(Boolean))).length,
    artistTech: new Set(all(vjs, (r) => fmList(r.y, "technologies"))).size,
    projectTech: new Set(all(projects, (r) => fmList(r.y, "technologies"))).size,
    projectType: new Set(all(projects, (r) => [fmScalar(r.y, "project_type")])).size,
    projectPlace: new Set(all(projects, (r) => [fmScalar(r.y, "location")])).size,
    studioEquip: new Set(all(studios, (r) => fmList(r.y, "equipment"))).size,
    studioType: new Set(all(studios, (r) => [fmScalar(r.y, "studio_type")])).size,
    studioPlace: new Set(all(studios, (r) => [fmScalar(r.y, "location")])).size,
  };
  const ca = (recs, fn, g, o) => uniqCI(all(recs, (r) => F.canonicaliseAll(fn(r), ALIASES, g, o))).length;
  const after = {
    artistStyle: ca(vjs, (r) => (fmScalar(r.y, "visual_style") || "").split(", "), "styles"),
    artistTech: ca(vjs, (r) => fmList(r.y, "technologies"), "tools"),
    projectTech: ca(projects, (r) => fmList(r.y, "technologies"), "tools"),
    projectType: ca(projects, (r) => [fmScalar(r.y, "project_type")], "project_types"),
    projectPlace: ca(projects, (r) => [fmScalar(r.y, "location")], "places", { place: true }),
    studioEquip: ca(studios, (r) => fmList(r.y, "equipment"), "tools"),
    studioType: ca(studios, (r) => [fmScalar(r.y, "studio_type")], "studio_types"),
    studioPlace: ca(studios, (r) => [fmScalar(r.y, "location")], "places", { place: true }),
  };
  return { raw, after };
}

test("normalisation shrinks every directory facet and leaves no prose / N/A options", () => {
  const { raw, after } = facetCounts();
  if (process.env.DISCOVER_COUNTS) console.log(JSON.stringify({ records: { artists: vjs.length, projects: projects.length, studios: studios.length }, raw, after }, null, 1));
  for (const k of Object.keys(raw)) assert.ok(after[k] < raw[k] || raw[k] <= 12, `${k}: ${raw[k]} -> ${after[k]}`);
  // the audit's worst offenders must come down substantially
  assert.ok(after.projectTech <= raw.projectTech * 0.6, `project tech ${raw.projectTech} -> ${after.projectTech}`);
  assert.ok(after.studioEquip <= raw.studioEquip * 0.7, `studio equipment ${raw.studioEquip} -> ${after.studioEquip}`);
  const labels = [
    ...projects.flatMap((r) => F.canonicaliseAll(fmList(r.y, "technologies"), ALIASES, "tools")),
    ...studios.flatMap((r) => F.canonicaliseAll(fmList(r.y, "equipment"), ALIASES, "tools")),
    ...projects.flatMap((r) => F.canonicaliseAll([fmScalar(r.y, "location")], ALIASES, "places", { place: true })),
  ];
  for (const l of labels) {
    assert.ok(l.length <= ALIASES.max_label_length, `prose option: ${l}`);
    assert.ok(!/^n\/a$/i.test(l) && !/\blikely\b/i.test(l), `bad option: ${l}`);
  }
  assert.ok(!labels.includes("Resolume Arena"), "Resolume Arena must merge into Resolume");
});

test("every technology_records target is a real technology record", () => {
  const names = new Set(collection("_technology").map((r) => fmScalar(r.y, "name")));
  for (const [k, v] of Object.entries(ALIASES.technology_records)) assert.ok(names.has(v), `${k} -> ${v}`);
});

// ---------- pure filter helpers ----------

const ITEMS = [
  { style: ["3d-renders", "motion-graphics"], country: ["usa"] },          // Beeple-like
  { style: ["data-aesthetics", "minimalism"], country: ["japan"] },        // Ikeda-like
  { style: ["minimalism"], country: ["japan"] },
  { style: ["projection-mapping"], country: ["france"] },
];

test("filterItems: OR within a facet, AND across facets; Japan + 3D Renders is empty", () => {
  const vis = (sel) => F.filterItems(ITEMS, sel).map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(vis({}), [0, 1, 2, 3]);
  assert.deepEqual(vis({ country: ["japan"] }), [1, 2]);
  assert.deepEqual(vis({ country: ["japan", "france"] }), [1, 2, 3]);
  assert.deepEqual(vis({ country: ["japan"], style: ["3d-renders"] }), []);
  // reset restores everything
  assert.deepEqual(vis({ country: [], style: [] }), [0, 1, 2, 3]);
  // exact value match: no substring hits ("mini" is not "minimalism")
  assert.deepEqual(vis({ style: ["mini"] }), []);
});

test("countOptions counts within the other facets' selection", () => {
  assert.deepEqual(F.countOptions(ITEMS, {}, "country"), { usa: 1, japan: 2, france: 1 });
  assert.deepEqual(F.countOptions(ITEMS, { style: ["minimalism"] }, "country"), { japan: 2 });
  // a facet's own selection does not shrink its own counts
  assert.deepEqual(F.countOptions(ITEMS, { country: ["japan"] }, "country"), { usa: 1, japan: 2, france: 1 });
});

test("filterOptions searches labels accent- and case-insensitively", () => {
  const opts = [{ value: "a", label: "Néstor" }, { value: "b", label: "TouchDesigner" }, { value: "c", label: "Resolume" }];
  assert.deepEqual(F.filterOptions(opts, "nest").map((o) => o.value), ["a"]);
  assert.deepEqual(F.filterOptions(opts, "  TOUCH ").map((o) => o.value), ["b"]);
  assert.equal(F.filterOptions(opts, "").length, 3);
});

test("URL query round-trips filter state (Back / shared links restore it)", () => {
  const keys = ["style", "tech", "country"];
  const qs = F.buildQuery({ style: ["3d-renders"], tech: [], country: ["japan", "usa"] }, { sort: "oldest" }, keys);
  assert.equal(qs, "?style=3d-renders&country=japan,usa&sort=oldest");
  const back = F.parseQuery(qs, keys);
  assert.deepEqual(back.selected, { style: ["3d-renders"], country: ["japan", "usa"] });
  assert.deepEqual(back.params, { sort: "oldest" });
  assert.equal(F.buildQuery({ style: [] }, {}, keys), "");
});

test("parseQuery ignores malformed percent-encoding instead of throwing", () => {
  const keys = ["style", "tech"];
  let out;
  assert.doesNotThrow(() => { out = F.parseQuery("?style=%E0%A4&view=list&utm_campaign=50%off&tech=resolume", keys); });
  assert.deepEqual(out.selected, { tech: ["resolume"] });
  assert.deepEqual(out.params, { view: "list" });
});

test("active-filter chips: name contains the visible text; focus never falls to <body>", () => {
  const src = read("assets/js/vjs-facets.js");
  assert.doesNotMatch(src, /setAttribute\('aria-label', 'Remove filter/, "no aria-label overriding the visible chip text");
  assert.match(src, /<span class="dc-sr-only">Remove filter <\/span><span class="dc-chip-facet">/);
  assert.match(src, /chipList\.querySelector\('button'\) \|\| f\.toggle/);
});

// ---------- templates ----------

test("all four directory pages share the facet toolbar, card and empty/reset pattern", () => {
  for (const p of ["artists/index.html", "projects/index.html", "studios/index.html", "technology/index.html"]) {
    const src = read(p);
    assert.ok(!/<select[^>]*vjs-filter-select/.test(src), `${p} still renders a raw filter <select>`);
    assert.match(src, /discover\/facet\.html/, `${p} uses the facet include`);
    assert.match(src, /discover\/canon\.html/, `${p} normalises via canon.html`);
    assert.match(src, /discover\/toolbar\.html/, `${p} uses the shared toolbar`);
    assert.match(src, /cards\/discover-card\.html/, `${p} uses the shared card`);
    assert.match(src, /data-facet-reset=/, `${p} has the empty-state reset`);
    assert.match(src, /vjs-facets\.js/, `${p} loads vjs-facets.js`);
    assert.match(src, /VJSFacets\.directory\(/, `${p} wires the directory`);
  }
  const toolbar = read("_includes/discover/toolbar.html");
  assert.match(toolbar, /role="status" aria-live="polite"/, "live result count");
  assert.match(toolbar, /data-facet-clear/, "Clear all");
  assert.match(toolbar, /data-view="list"/, "grid/list toggle");
  assert.match(toolbar, /data-sort="oldest"/, "Latest/Oldest sort");
  assert.match(read("projects/index.html"), /sort="true"/, "projects keep Latest/Oldest");
  const facet = read("_includes/discover/facet.html");
  assert.match(facet, /<label[^>]+for="dc-\{\{/, "search input has a visible <label for>");
  assert.match(facet, /type="checkbox"/);
  assert.match(read("assets/js/vjs-facets.js"), /Remove filter /, "chips are labelled Remove filter X");
});

test("cards and the artist hero render a typographic fallback for missing media", () => {
  const src = read("_includes/discover/media-src.html");
  assert.match(src, /site\.static_files/, "build-time existence check");
  const card = read("_includes/cards/discover-card.html");
  assert.match(card, /onerror=/, "runtime swap when the image fails");
  assert.match(card, /dc-card-fallback/);
  assert.match(read("artists/index.html"), /No verified portrait/);
  const portrait = read("_includes/discover/portrait.html");
  assert.match(portrait, /No verified portrait/);
  assert.match(portrait, /onerror=/);
  assert.match(read("_includes/cards/artist-card.html"), /discover\/portrait\.html/, "home/hub artist cards share the fallback");
  assert.match(read("_includes/discover/detail-header.html"), /discover\/portrait\.html/, "artist hero uses the fallback");
});

test("built: artists whose portrait file is missing get the fallback and never an <img> for that path", (t) => {
  if (!haveBuild()) return t.skip("_site not built with this branch");
  const recs = vjs.map((r) => ({ name: r.file.replace(/\.md$/, ""), img: fmScalar(r.y, "image") })).filter((r) => r.img && r.img.startsWith("/"));
  const missing = recs.filter((r) => !fs.existsSync(path.join(ROOT, r.img)));
  const present = recs.filter((r) => fs.existsSync(path.join(ROOT, r.img)));
  assert.ok(present.length > 0, "some artists have real portraits");
  const index = fs.readFileSync(built("artists/index.html"), "utf8");
  for (const r of missing) {
    const page = fs.readFileSync(built(`artists/${r.name}.html`), "utf8");
    assert.ok(!page.includes(`src="${r.img}"`) && !index.includes(`src="${r.img}"`), `${r.name}: no <img> for missing ${r.img}`);
    assert.match(page, /class="dc-portrait-fallback" role="img" aria-label="[^"]*: no verified portrait" style="display:flex/, `${r.name}: visible hero fallback`);
    const card = index.slice(index.indexOf(`href="/artists/${r.name}"`));
    assert.match(card.slice(0, 1500), /No verified portrait/, `${r.name}: card fallback`);
  }
  for (const r of present) {
    const page = fs.readFileSync(built(`artists/${r.name}.html`), "utf8");
    assert.ok(page.includes(`src="${r.img}"`), `${r.name}: real portrait rendered`);
    assert.match(page, /class="dc-portrait-fallback"[^>]*style="display:none/, `${r.name}: fallback hidden while the portrait shows`);
  }
});

test("built: studio hero fallback is out of the accessibility tree while a real image shows", (t) => {
  if (!haveBuild()) return t.skip("_site not built with this branch");
  for (const r of studios) {
    const name = r.file.replace(/\.md$/, "");
    const f = built(`studios/${name}.html`);
    if (!fs.existsSync(f)) continue;
    const html = fs.readFileSync(f, "utf8");
    const head = html.slice(html.indexOf("dc-detail-header"), html.indexOf("</header>", html.indexOf("dc-detail-header")));
    const fb = head.match(/<div class="dc-card-fallback"[^>]*>/);
    assert.ok(fb, `${name}: hero fallback present`);
    const hasImg = /<img class="dc-card-img"/.test(head);
    assert.equal(/style="display:none"/.test(fb[0]), hasImg, `${name}: fallback hidden iff an image is rendered`);
  }
});

test("booking drawer markup: labelled modal dialog with a text Close button", () => {
  const layout = read("_layouts/vjs-detail.html");
  const m = layout.match(/<div class="vjs-book-overlay"[^>]*>/);
  assert.ok(m, "booking overlay present");
  assert.match(m[0], /role="dialog"/);
  assert.match(m[0], /aria-modal="true"/);
  assert.match(m[0], /aria-labelledby="bookingTitle"/);
  assert.match(layout, /id="bookingTitle"/);
  assert.match(layout, /class="vjs-book-close"[^>]*>\s*Close\s*</);
  assert.match(read("assets/css/discover.css"), /\.vjs-book-overlay\s*\{[^}]*z-index:\s*1000[2-9]/);
});

test("booking drawer: contact_saved:false shows an alert with the reference and submit@vjstv.com", () => {
  const layout = read("_layouts/vjs-detail.html");
  assert.match(layout, /id="bookContactFail" role="alert" tabindex="-1" hidden/);
  assert.match(layout, /href="mailto:submit@vjstv\.com"/);
  assert.match(layout, /result\.data\.contact_saved === false/, "only an explicit false triggers it (absent = saved)");
  assert.match(layout, /couldn(?:’|\\u2019)t store your contact address\. Please email submit@vjstv\.com and quote ' \+ n \+ ' so we can reply\./);
  assert.match(layout, /fail\.focus\(\)/);
  assert.match(layout, /\(failMsg && !failMsg\.hidden\) \? failMsg/, "reopening focuses the visible message, not the hidden form");
  const rule = read("assets/css/discover.css").match(/\.vjs-book-contact-fail \{[^}]*\}/)[0];
  assert.doesNotMatch(rule, /#ff4dc4|#ff00aa|255, 0, 170/i, "magenta is reserved for verified live");
  assert.match(rule, /#6b6b8a/);
});

test("technology pages separate computed Confirmed users from Typical audience", () => {
  assert.match(read("_layouts/vjs-detail.html"), /discover\/tech-users\.html/);
  const inc = read("_includes/discover/tech-users.html");
  assert.match(inc, /Confirmed users/);
  assert.match(inc, /Typical audience/);
  assert.match(inc, /No confirmed users/);
});

// ---------- built site (skips without _site) ----------

const SITE = path.join(ROOT, "_site");
const built = (p) => path.join(SITE, p);
const haveBuild = () => fs.existsSync(built("artists/index.html")) && /data-facet=/.test(fs.readFileSync(built("artists/index.html"), "utf8"));

test("built: facet options carry no N/A or prose and Resolume variants merge", (t) => {
  if (!haveBuild()) return t.skip("_site not built with this branch");
  for (const p of ["artists/index.html", "projects/index.html", "studios/index.html"]) {
    const html = fs.readFileSync(built(p), "utf8");
    const labels = [...html.matchAll(/data-facet-option[^>]*data-label="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(labels.length > 0, `${p} has facet options`);
    for (const l of labels) {
      assert.ok(!/^n\/a$/i.test(l), `${p}: N/A option`);
      assert.ok(l.length <= ALIASES.max_label_length, `${p}: prose option "${l}"`);
    }
    assert.ok(!labels.includes("Resolume Arena"), `${p}: Resolume Arena not merged`);
  }
});

test("built: Akai APC40 page has no fake confirmed users and keeps the generic audience", (t) => {
  const f = built("technology/akai-apc40.html");
  const g = fs.existsSync(f) ? f : built("technology/akai-apc40/index.html");
  if (!fs.existsSync(g) || !haveBuild()) return t.skip("_site not built with this branch");
  const html = fs.readFileSync(g, "utf8");
  assert.match(html, /Confirmed users/);
  assert.match(html, /No confirmed users/);
  assert.match(html, /Typical audience/);
  const aud = section(html, "dc-audience");
  assert.match(aud, /VJs/);
  assert.match(aud, /Live performers/);
  assert.doesNotMatch(aud, /<a /, "generic audience must not be linked");
  assert.doesNotMatch(aud, /not verified/i);
});

test("named_users holds the owner-confirmed artists and no generic audience phrases", () => {
  const named = ALIASES.named_users;
  assert.ok(Array.isArray(named));
  for (const n of ["vj kai", "nova spectrum", "aurora fractals", "pixel storm", "luna visuals", "flux collective"]) {
    assert.ok(named.includes(n), n);
  }
  for (const g of ["vjs", "live performers", "motion designers", "club vjs"]) assert.ok(!named.includes(g), g);
  assert.match(read("_includes/discover/tech-users.html"), /named_users/);
  assert.doesNotMatch(read("_includes/discover/tech-users.html"), /not verified/i);
});

const techPage = (name) => {
  const f = built(`technology/${name}.html`);
  return fs.existsSync(f) ? f : built(`technology/${name}/index.html`);
};
const section = (html, cls) => {
  const i = html.indexOf(`class="vjs-sidebar-card ${cls}"`);
  return i < 0 ? "" : html.slice(i, html.indexOf("</section>", i));
};

test("built: Resolume lists computed records and named artists under Confirmed users", (t) => {
  const g = techPage("resolume");
  if (!fs.existsSync(g) || !haveBuild()) return t.skip("_site not built with this branch");
  const html = fs.readFileSync(g, "utf8");
  const conf = section(html, "dc-confirmed");
  assert.match(conf, /href="\/artists\//, "links at least one artist record");
  for (const n of ["VJ Kai", "Nova Spectrum", "Pixel Storm"]) {
    assert.match(conf, new RegExp(`<span class="dc-credit-plain">${n}</span>`), `${n} listed as plain text (no record yet)`);
  }
  // every used_by entry on Resolume is a named artist, so there is no generic audience section
  assert.equal(section(html, "dc-audience"), "");
});

test("built: generic used_by phrases stay under Typical audience, unlinked", (t) => {
  const g = techPage("after-effects");
  if (!fs.existsSync(g) || !haveBuild()) return t.skip("_site not built with this branch");
  const html = fs.readFileSync(g, "utf8");
  const aud = section(html, "dc-audience");
  assert.match(aud, /Motion designers/);
  assert.doesNotMatch(aud, /<a /);
  assert.doesNotMatch(section(html, "dc-confirmed"), /Motion designers/);
});

test("share images (og:image / twitter:image) only point at files that exist", (t) => {
  assert.match(read("_includes/core/head/meta-og-tags.html"), /discover\/media-src\.html/, "uses the static_files check");
  if (!haveBuild()) return t.skip("_site not built with this branch");
  const pages = [
    ...fs.readdirSync(built("artists")).filter((f) => f.endsWith(".html") && f !== "index.html").map((f) => `artists/${f}`),
    ...fs.readdirSync(built("studios")).filter((f) => f.endsWith(".html") && f !== "index.html").map((f) => `studios/${f}`),
  ];
  assert.ok(pages.length >= 80, `found ${pages.length} record pages`);
  for (const p of pages) {
    const html = fs.readFileSync(built(p), "utf8");
    for (const m of html.matchAll(/<meta (?:property|name)="(?:og|twitter):image" content="([^"]+)"/g)) {
      const u = new URL(m[1], "https://vjstv.com");
      if (u.hostname !== "vjstv.com") continue;
      assert.ok(fs.existsSync(path.join(SITE, decodeURIComponent(u.pathname))), `${p}: ${m[1]} is not in the build`);
    }
  }
  const beeple = fs.readFileSync(built("artists/beeple.html"), "utf8");
  assert.match(beeple, /property="og:image" content="https:\/\/vjstv\.com\/assets\/images\/meta-image\.webp"/, "missing portrait falls back to the default share image");
  assert.doesNotMatch(beeple, /artists\/beeple\.jpg/, "the missing file is not referenced anywhere on the page");
});

test("built: no two pages share a <title> (cross-collection namesakes get a type suffix)", (t) => {
  if (!haveBuild()) return t.skip("_site not built with this branch");
  // Known data issue, not a template one: _studios/uva.md and _studios/united-visual-artists.md are two
  // records for the same studio (same collection). Remove this entry once one record is retired.
  const KNOWN_SAME_RECORD = new Set(["United Visual Artists | VJs TV"]);
  const byTitle = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) {
        const m = fs.readFileSync(p, "utf8").match(/<title>([^<]*)<\/title>/);
        if (!m) continue;
        const k = m[1].trim();
        byTitle.set(k, [...(byTitle.get(k) || []), path.relative(SITE, p)]);
      }
    }
  };
  walk(SITE);
  const dups = [...byTitle].filter(([k, v]) => v.length > 1 && !KNOWN_SAME_RECORD.has(k));
  assert.deepEqual(dups, [], "duplicate <title>s");
  const q = fs.readFileSync(built("studios/quayola-studio.html"), "utf8");
  assert.match(q, /<title>Quayola \(Studio\) \| VJs TV<\/title>/);
  assert.match(q, /property="og:title" content="Quayola \(Studio\) \| VJs TV"/);
  const a = fs.readFileSync(built("artists/quayola.html"), "utf8");
  assert.match(a, /<title>Quayola \| VJs TV<\/title>/, "the artist keeps the plain title");
  assert.match(fs.readFileSync(built("studios/seeper.html"), "utf8"), /<title>Seeper \| VJs TV<\/title>/, "non-colliding titles unchanged");
});

test("built: Liquid normalisation (canon.html) matches the JS mirror option-for-option", (t) => {
  if (!haveBuild()) return t.skip("_site not built with this branch");
  const builtLabels = (page, facet) => {
    const html = fs.readFileSync(built(page), "utf8");
    const i = html.indexOf(`data-facet="${facet}"`);
    let j = html.indexOf('data-facet="', i + 10);
    if (j < 0) j = html.length;
    return new Set([...html.slice(i, j).matchAll(/data-facet-option data-label="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&")));
  };
  const jsLabels = (recs, fn, g, o) => new Set(uniqCI(recs.flatMap((r) => F.canonicaliseAll(fn(r), ALIASES, g, o))));
  const cases = [
    ["projects/index.html", "tech", jsLabels(projects, (r) => fmList(r.y, "technologies"), "tools")],
    ["studios/index.html", "equipment", jsLabels(studios, (r) => fmList(r.y, "equipment"), "tools")],
    ["artists/index.html", "style", jsLabels(vjs, (r) => (fmScalar(r.y, "visual_style") || "").split(", "), "styles")],
    ["projects/index.html", "country", jsLabels(projects, (r) => [fmScalar(r.y, "location")], "places", { place: true })],
  ];
  for (const [page, facet, expected] of cases) {
    assert.deepEqual([...builtLabels(page, facet)].sort(), [...expected].sort(), `${page} ${facet}`);
  }
});
