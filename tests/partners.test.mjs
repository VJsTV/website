// tests/partners.test.mjs
// ---------------------------------------------------------------------------
// Regressions for the 7 Dec 2026 audit of /sponsors/, /partners/ and the shared
// footer. Source-level checks (no build needed), plus a round-trip of the
// partner enquiry handler with a fake env and a stubbed fetch: no network,
// no real GitHub issue.
//
// Run with:  node --test 'tests/**/*.test.mjs'
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

// Visitor-facing sources owned by the partners/sponsors work.
const PAGE_SOURCES = [
  "sponsors/index.html",
  "partners/index.html",
  "business-model/index.html",
  "_includes/partners/audience-stats.html",
  "_includes/partners/enquiry-form.html",
  "_includes/vjstv-footer.html",
];
const DATA = "_data/sponsorship.yml";

// ---------- tiny, dependency-free reader for _data/sponsorship.yml ----------
function readTiers() {
  const yml = read(DATA);
  const block = yml.split(/^tiers:\s*$/m)[1].split(/^\S/m)[0];
  return block.split(/^ {2}- id: /m).slice(1).map((chunk) => {
    const field = (k) => {
      const m = chunk.match(new RegExp("^ {4}" + k + ':\\s*"?([^"\\n]*)"?\\s*$', "m"));
      return m ? m[1] : undefined;
    };
    return {
      id: chunk.split("\n")[0].trim(),
      name: field("name"),
      price_display: field("price_display"),
      price_verified: field("price_verified"),
    };
  });
}

// ---------- drafting copy ----------
test("no internal drafting copy on visitor-facing partner pages", () => {
  for (const p of PAGE_SOURCES) {
    const src = read(p);
    assert.doesNotMatch(src, /your revenue page/i, p + ' still says "Your Revenue Page"');
    assert.doesNotMatch(src, /investor-ready/i, p);
    assert.doesNotMatch(src, /This is attractive for sponsors/i, p);
    assert.doesNotMatch(src, /Built for sponsor partnerships/i, p);
  }
});

// ---------- commercial figures ----------
test("no unverified price literals ($50K, $30K, any $NK) in pages or sponsorship data", () => {
  for (const p of [...PAGE_SOURCES, DATA]) {
    const src = read(p);
    assert.ok(!src.includes("$50K"), p + " contains $50K");
    assert.ok(!src.includes("$30K"), p + " contains $30K");
    assert.doesNotMatch(src, /\$\s?\d+(?:[.,]\d+)?\s?K\b/i, p + " contains a $NK price");
  }
  const sponsors = read("sponsors/index.html");
  assert.doesNotMatch(sponsors, /basePrices|vjsGetPriceMultiplier/, "traffic-based price multiplier is back");
  assert.doesNotMatch(sponsors, /\b(Platinum|Gold|Silver)\b/, "sub-package names that disagreed with the cards are back");
});

test("tier data: exactly the four page tiers, Terms on request unless verified", () => {
  const tiers = readTiers();
  assert.deepEqual(tiers.map((t) => t.id), ["title", "technology", "creative", "equipment"]);
  assert.deepEqual(tiers.map((t) => t.name), ["Title Sponsor", "Technology Partners", "Creative Partners", "Equipment Partners"]);
  for (const t of tiers) {
    if (t.price_verified !== "true") {
      assert.equal(t.price_display, "Terms on request", t.id + " shows an unverified price");
    }
  }
  assert.match(read(DATA), /^default_price_display:\s*"Terms on request"/m);
});

test("cards, dialog and enquiry select all read the same tier data", () => {
  const sponsors = read("sponsors/index.html");
  const partners = read("partners/index.html");
  const form = read("_includes/partners/enquiry-form.html");
  assert.ok(!/var tierData\s*=|var sponsorData\s*=/.test(sponsors + partners), "hard-coded tier JS data is back");
  // cards
  assert.match(sponsors, /\{%-?\s*for t in _sp\.tiers/);
  assert.match(partners, /\{%-?\s*for t in _sp\.tiers/);
  // dialog templates
  assert.match(sponsors, /<template id="tier-tpl-\{\{ t\.id \}\}"/);
  // enquiry select
  assert.match(form, /for t in _sp\.tiers[\s\S]*?<option value="\{\{ t\.name \| escape \}\}" data-tier-id="\{\{ t\.id \}\}"/);
  assert.ok(!form.includes("Technology Partner<"), "old singular option labels are back");
});

// ---------- audience figures ----------
test("unverifiable audience claims are not rendered", () => {
  const banned = [/10,000\+/, /\b97\b[^0-9]*Community/i, /Community Members/i, /50\+?\s*countries/i, /200\+\s*cities/i,
    /100%\s*Purchase/i, /50K\+/i, /35K\/month/i, /23<\/div><div class="vjs-stat-label">Live Events/i];
  for (const p of PAGE_SOURCES) {
    const src = read(p);
    for (const re of banned) assert.doesNotMatch(src, re, p + " contains " + re);
  }
  // The data file keeps them only as verified:false records, never rendered.
  const yml = read(DATA);
  const claims = yml.split(/^unverified_claims:\s*$/m)[1] || "";
  assert.ok(claims.length > 0, "unverified_claims list missing");
  assert.doesNotMatch(claims, /verified:\s*true/);
  for (const p of PAGE_SOURCES) assert.doesNotMatch(read(p), /(_sp|sponsorship)\.unverified_claims/, p + " renders unverified claims");
});

test("stats are computed from collections and labelled precisely", () => {
  const src = read("_includes/partners/audience-stats.html");
  for (const [expr, label] of [
    ["site.vjs | size", "Artists profiled on VJs&nbsp;TV"],
    ["site.projects | size", "Projects documented"],
    ["site.studios | size", "Studios listed"],
    ["site.technology | size", "Tools &amp; technologies profiled"],
    ["site.events | size", "Events listed, past and upcoming"],
    ["_ps_country_count", "Countries with a profiled artist"],
  ]) {
    assert.ok(src.includes("{{ " + expr + " }}"), "missing computed " + expr);
    assert.ok(src.includes(label), "missing label " + label);
  }
  // country normalisation: structured field, UK merged, non-countries excluded
  assert.match(src, /_a\.country/);
  assert.match(src, /when "UK"[^%]*-%\}\s*\{%-\s*assign _c = "United Kingdom"/);
  assert.match(src, /when "International", "Online"/);
  for (const p of ["sponsors/index.html", "partners/index.html"]) {
    assert.match(read(p), /\{% include partners\/audience-stats\.html %\}/, p + " does not use the shared stats");
    assert.doesNotMatch(read(p), /location \| split/, p + " still counts countries from location strings");
  }
});

test("countries-with-a-profiled-artist count matches the structured data (and the build, if present)", (t) => {
  const norm = (c) => {
    c = c.trim();
    if (["UK", "U.K.", "England", "Scotland", "Wales", "Northern Ireland", "Great Britain"].includes(c)) return "United Kingdom";
    if (["US", "U.S.", "U.S.A.", "United States", "United States of America"].includes(c)) return "USA";
    if (["International", "Online", "Worldwide", "Global", "Remote", ""].includes(c)) return null;
    return c;
  };
  const set = new Set();
  for (const f of readdirSync(join(ROOT, "_vjs"))) {
    const m = read(join("_vjs", f)).match(/^country:\s*"?([^"\n]*)"?\s*$/m);
    const c = m ? norm(m[1]) : null;
    if (c) set.add(c);
  }
  assert.ok(set.size > 0);
  assert.ok(!set.has("UK") && !set.has("International"));
  const built = join(ROOT, "_site/sponsors/index.html");
  if (!existsSync(built)) return t.skip("_site not built");
  const html = readFileSync(built, "utf8");
  const n = html.match(/data-stat="countries">(\d+)</);
  if (!n) return t.skip("_site is from an older build without the stats include");
  assert.equal(Number(n[1]), set.size);
});

// ---------- tier -> enquiry ----------
test("tier buttons are plain <button>s (no aria-pressed toggle); form posts tier; states are announced", () => {
  const sponsors = read("sponsors/index.html");
  const partners = read("partners/index.html");
  const form = read("_includes/partners/enquiry-form.html");
  for (const src of [sponsors, partners]) {
    // R25: they select a tier and move focus to the form; they are not toggles.
    assert.match(src, /<button type="button" class="vjs-pt-btn vjs-pt-btn-solid" data-select-tier="\{\{ t\.id \}\}">Enquire<span class="vjs-pt-sr-only"> about \{\{ t\.name \}\}<\/span><\/button>/);
    assert.doesNotMatch(src, /aria-pressed/);
    assert.doesNotMatch(src, /<div class="vjs-tier-card"[^>]*onclick=/, "clickable div cards are back");
    assert.doesNotMatch(src, /vjs-bm-sponsor-card[^>]*onclick=/);
  }
  assert.doesNotMatch(form, /setAttribute\('aria-pressed'/);
  assert.match(form, /id="partner-tier-status" class="vjs-pt-tier-status" role="status"/);
  assert.match(form, /<select id="partner-tier" name="tier"/);
  assert.match(form, /tier: tier,/);
  assert.match(form, /id="partner-enquiry-error" class="vjs-pt-error" role="alert"/);
  assert.match(form, /id="partner-enquiry-success" class="vjs-pt-success" role="status"/);
  assert.match(form, /var tierText = tier \|\| 'a partnership/, "success text no longer repeats the tier");
  assert.match(form, /Your enquiry about ' \+ tierText/);
  assert.match(form, /URLSearchParams\(window\.location\.search\)\.get\('tier'\)/, "?tier= deep link support missing");
  for (const l of ["partner-full-name", "partner-company", "partner-email", "partner-tier", "partner-message"]) {
    assert.match(form, new RegExp('<label for="' + l + '"'), "missing label for " + l);
  }
});

test("success keeps the funnel: redirect to /thank-you/partner/?tier=<id>, status message as fallback", () => {
  const form = read("_includes/partners/enquiry-form.html");
  assert.match(form, /'\/thank-you\/partner\/\?source=' \+ encodeURIComponent\(/);
  assert.match(form, /'&tier=' \+ encodeURIComponent\(tierId\)/);
  assert.match(form, /window\.location\.assign\(url\)/);
  // fallback message is set before redirecting
  assert.ok(form.indexOf("okBox.textContent = 'Thank you.") < form.indexOf("window.location.assign(url)"));
  // never put personal data in the URL
  const urlExpr = form.match(/var url = ([\s\S]*?);\n/)[1];
  assert.doesNotMatch(urlExpr, /email|name/i);
  const thanks = read("thank-you/partner/index.html");
  assert.match(thanks, /for t in _sp\.tiers/, "thank-you page should read tier names from _data/sponsorship.yml");
  assert.match(thanks, /params\.get\('tier'\)/);
  assert.match(thanks, /el\.textContent = 'Your enquiry about ' \+ name/);
  assert.match(thanks, /window\.vjsTrack\('partner_sent'/);
});

test("/business-model/ is a noindex redirect stub to /partners/ and nothing links to it", () => {
  const stub = read("business-model/index.html");
  assert.match(stub, /^---\nlayout: null\npermalink: \/business-model\/\nsitemap: false\n---/);
  assert.match(stub, /<meta name="robots" content="noindex">/);
  assert.match(stub, /<link rel="canonical" href="\{\{ '\/partners\/' \| absolute_url \}\}">/);
  assert.match(stub, /<meta http-equiv="refresh" content="0; url=\{\{ '\/partners\/' \| relative_url \}\}">/);
  assert.match(stub, /<a href="\{\{ '\/partners\/' \| relative_url \}\}">/);
  assert.ok(stub.length < 1200, "stub should stay minimal");

  const skip = new Set([".git", "_site", "node_modules", ".jekyll-cache", "business-model", "tests", "vendor", ".bundle"]);
  const exts = /\.(html|md|markdown|yml|yaml|xml|json|js|mjs|toml|liquid|txt)$|^_headers$|^_redirects$/;
  const hits = [];
  (function walk(dir) {
    for (const ent of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const rel = dir ? dir + "/" + ent.name : ent.name;
      if (ent.isDirectory()) { walk(rel); continue; }
      if (!exts.test(ent.name)) continue;
      if (/\/business-model\b/.test(read(rel))) hits.push(rel);
    }
  })("");
  assert.deepEqual(hits, [], "links to /business-model/ remain");
});

test("tier dialog is an accessible modal with a labelled Close button", () => {
  const src = read("sponsors/index.html");
  assert.match(src, /id="vjs-tier-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"/);
  assert.match(src, /<button type="button" class="vjs-pt-close" id="vjs-tier-modal-close">Close<\/button>/);
  assert.doesNotMatch(src, /class="vjs-modal-close"[^>]*>&#10005;/, "glyph-only close is back");
  assert.match(src, /e\.key === 'Escape'/);
  assert.match(src, /e\.key === 'Tab'/);
  assert.match(src, /opener\.focus\(\)/);
});

// ---------- footer ----------
test("shared footer: labelled nav with legal, submission terms, partners and free loops", () => {
  const f = read("_includes/vjstv-footer.html");
  const nav = f.match(/<nav class="vjstv-footer-cols" aria-label="Footer">([\s\S]*?)<\/nav>/);
  assert.ok(nav, 'no <nav aria-label="Footer">');
  for (const href of ["/terms", "/terms#submissions", "/privacy", "/license", "/sitemap", "/partners", "/free-loops/"]) {
    assert.ok(nav[1].includes('href="' + href + '"'), "footer nav missing " + href);
  }
  const groups = [...nav[1].matchAll(/<h2 class="vjstv-footer-heading"[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["Watch", "Discover", "Marketplace", "Connect", "Legal"]);
});

test("report-issue dialog: modal semantics, text Close, Cancel still closes", () => {
  const f = read("_includes/vjstv-footer.html");
  assert.match(f, /id="report-modal-global"[^>]*role="dialog" aria-modal="true" aria-labelledby="report-modal-title"/);
  assert.match(f, /<button type="button" class="vjstv-report-close" onclick="closeReportModal\(\)">Close<\/button>/);
  assert.match(f, /<button type="button" class="vjstv-report-cancel" onclick="closeReportModal\(\)">Cancel<\/button>/);
  assert.match(f, /function closeReportModal\(\)/);
  assert.match(f, /vjsReportOpener\.focus\(\)/, "focus is not returned to the opener");
  for (const id of ["report-reporter-name", "report-reporter-email", "report-description"]) {
    assert.match(f, new RegExp('<label class="vjs-form-label" for="' + id + '"'));
  }
});

test("partners, sponsors, legal, sitemap and free-loops pages use the shared footer", () => {
  for (const p of ["sponsors/index.html", "partners/index.html", "terms/index.html", "privacy/index.html",
    "license/index.html", "sitemap.html", "free-loops/index.html"]) {
    assert.match(read(p), /\{% include vjstv-footer\.html %\}/, p + " lacks the shared footer");
  }
  assert.doesNotMatch(read("partners/index.html"), /&copy; 2025 VJs TV/, "partners page still has its own footer bar");
});

test("terms anchors are kept", () => {
  const terms = read("terms/index.html");
  for (const id of ["agreement", "services", "content", "submissions", "acceptable-use", "partnerships", "liability", "disputes", "contact"]) {
    assert.match(terms, new RegExp('<section id="' + id + '"'), "missing #" + id);
  }
});

// ---------- partner handler round-trip (fake env, stubbed fetch) ----------
function fakeKV() {
  const m = new Map();
  return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
}

async function postPartner(payload) {
  const { handle } = await import("../functions/api/partner.js");
  const env = { GITHUB_TOKEN: "test-token", ALLOW_PREVIEW_ORIGINS: "1", RATE_LIMIT_KV: fakeKV() };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: 1, number: 4242 }), { status: 201, headers: { "Content-Type": "application/json" } });
  };
  try {
    const req = new Request("http://localhost:8788/api/partner", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:8788", "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify(payload),
    });
    const res = await handle(req, env);
    return { res, json: await res.json(), calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("partner handler round-trips the selected tier into the enquiry (stubbed GitHub)", async () => {
  const { res, json, calls } = await postPartner({
    full_name: "Test Person", company: "Example Co", email: "test@example.com",
    tier: "Technology Partners", message: "Unit test enquiry.",
  });
  assert.equal(res.status, 201);
  assert.equal(json.success, true);
  assert.equal(calls.length, 1, "expected exactly one (stubbed) GitHub call");
  assert.match(calls[0].url, /^https:\/\/api\.github\.com\/repos\/.+\/issues$/);
  assert.match(calls[0].body.body, /\*\*Partnership Tier:\*\* Technology Partners/);
  // "needs-contact" is added by the shared email-masking helper (marketplace
  // branch) when no email binding is present, as in this stubbed env.
  const labels = calls[0].body.labels;
  assert.equal(labels[0], "partnership");
  assert.ok(labels.every((l) => l === "partnership" || l === "needs-contact"), `unexpected labels: ${labels}`);
});

test("partner handler: no tier chosen is recorded as 'Not sure yet'; missing fields rejected", async () => {
  const ok = await postPartner({ full_name: "A", email: "a@example.com", tier: "", message: "Hi" });
  assert.equal(ok.res.status, 201);
  assert.match(ok.calls[0].body.body, /\*\*Partnership Tier:\*\* Not sure yet/);
  const bad = await postPartner({ full_name: "", email: "a@example.com", tier: "Title Sponsor", message: "Hi" });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.json.success, false);
  assert.equal(bad.calls.length, 0, "no GitHub call on invalid input");
});

// ---------- mobile bottom nav + newsletter (live in the footer include) ----------
test("mobile bottom nav: Watch / Events / Search / Submit with labels, aria-current, no red live item", () => {
  const f = read("_includes/vjstv-footer.html");
  const nav = f.match(/<nav class="vjs-mobile-nav"[^>]*aria-label="Mobile navigation">([\s\S]*?)<\/nav>/);
  assert.ok(nav, "mobile nav missing");
  const items = [...nav[1].matchAll(/<a href="([^"]+)"[^>]*>[\s\S]*?<span class="vjs-mobile-nav-label">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(items, [["/live/", "Watch"], ["/events/", "Events"], ["/search/", "Search"], ["/submit/", "Submit"]]);
  assert.doesNotMatch(nav[1], /live-item/, "red live indicator is back");
  assert.match(f, /setAttribute\('aria-current', 'page'\)/);
  const item = read("assets/css/vjstv.css").match(/\.vjs-mobile-nav-item \{[^}]*\}/)[0];
  assert.match(item, /min-height: 44px/);
});

test("footer newsletter input keeps a visible focus ring and a real label", () => {
  const css = read("assets/css/vjstv.css");
  const rule = css.match(/\.vjstv-footer-newsletter-form input \{[^}]*\}/)[0];
  assert.doesNotMatch(rule, /outline:\s*none/);
  assert.match(css, /\.vjstv-footer-newsletter-form \{[^}]*border: 1px solid #6b6b8a/);
  const f = read("_includes/vjstv-footer.html");
  assert.match(f, /<label for="vjstv-footer-email"[^>]*>[^<]+<\/label>\s*<input type="email" id="vjstv-footer-email"/);
  assert.match(f, /\.vjstv-footer input:focus-visible[^{]*\{ outline:2px solid #00f9ff !important; outline-offset:3px; \}/);
});

test("placeholders on partner/footer forms use #a3a3c8 and the enquiry form has none", () => {
  assert.doesNotMatch(read("_includes/partners/enquiry-form.html"), /placeholder=/, "enquiry form should rely on labels, not placeholders");
  assert.match(read("_includes/vjstv-footer.html"), /\.vjstv-report-form \.vjs-form-input::placeholder \{ color:#a3a3c8;/);
  assert.match(read("assets/css/vjstv.css"), /\.vjstv-footer-newsletter-form input::placeholder \{ color: #a3a3c8;/);
});

test("footer bar wraps at every width (fixes 840px overflow at 768px)", () => {
  const bar = read("assets/css/vjstv.css").match(/\n\.vjstv-footer-bar \{[^}]*\}/)[0];
  assert.match(bar, /flex-wrap: wrap/);
});

// ---------- pre-push review fixes (R24, R26, R34) ----------
test("R24: tier and sponsor button hovers keep >= 4.5:1 and do not use magenta", () => {
  const css = read("assets/css/partners.css");
  const hover = css.match(/\.vjs-pt-btn-solid:hover \{[^}]*\}/)[0];
  assert.match(hover, /background: #00f9ff/);
  assert.match(hover, /color: #000/);
  assert.match(css, /\.vjs-pt-modal \.vjs-btn-sponsor:hover,\s*\.vjs-pt-enquiry \.vjs-btn-sponsor:hover \{ background: #00f9ff;[^}]*color: #000/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /#ff00aa|#ff00ff/i, "magenta is reserved for verified live");
  assert.doesNotMatch(read(DATA), /color: "#ff00(aa|ff)"/i);
});

test("R26: /sponsors/#tier-<id> opens that tier's 'What's included' dialog", () => {
  const sponsors = read("sponsors/index.html");
  assert.match(sponsors, /function openFromHash\(\)/);
  assert.match(sponsors, /\/\^#tier-\(\[a-z0-9-\]\+\)\$\//);
  assert.match(sponsors, /window\.addEventListener\('hashchange', openFromHash\)/);
  assert.match(read("partners/index.html"), /href="\/sponsors\/#tier-\{\{ t\.id \}\}">What&rsquo;s included/);
});

test("R34: analytics block never shows zeroed fallback data as real traffic, and is not labelled Live", () => {
  const inc = read("_includes/analytics-charts.html");
  assert.doesNotMatch(inc, /Live Audience Data/i);
  assert.match(inc, /<section id="vjs-audience-data"[^>]*\shidden[\s>]/, "block must start hidden");
  assert.match(inc, /data\.error \|\| !Array\.isArray\(data\.dailyData\) \|\| data\.dailyData\.length === 0/);
  assert.match(inc, /section\.hidden = false/);
  assert.ok(inc.indexOf("data.error ||") < inc.indexOf("section.hidden = false"), "must check data.error before revealing");
  for (const p of PAGE_SOURCES) assert.doesNotMatch(read(p), /Website traffic below/, p + " points at a block that may be hidden");
});

// ---------- contact_saved:false (private inbox failed; issue filed with masked address) ----------
test("partner enquiry: contact_saved:false never promises an email reply; carries contact=0 to the thank-you page", () => {
  const form = read("_includes/partners/enquiry-form.html");
  assert.match(form, /var contactSaved = r\.data\.contact_saved !== false;/, "absent field must count as saved");
  assert.match(form, /if \(contactSaved\) \{\s*okBox\.textContent = 'Thank you\. Your enquiry about ' \+ tierText \+\s*' has been sent\. We’ll reply to '/);
  assert.match(form, /vjsContactWarning\(errBox, ref, 'enquiry'\)/);
  assert.match(form, /id="partner-enquiry-error" class="vjs-pt-error" role="alert"/);
  assert.match(form, /\(contactSaved \? '' : '&contact=0' \+ \(ref \? '&ref=' \+ ref : ''\)\)/);
  assert.match(form, /var addr = 'submit@vjstv\.com';/);
  assert.match(form, /a\.href = 'mailto:' \+ addr/);
  assert.match(form, /but couldn’t store your contact address\. Please email /);
  assert.match(form, /' and quote #' \+ ref \+ ' so we can reply\.'/);
  const thanks = read("thank-you/partner/index.html");
  assert.match(thanks, /params\.get\('contact'\) === '0'/);
  assert.match(thanks, /id="vjs-partner-thanks-contact" role="alert"/);
  assert.match(thanks, /getElementById\('vjs-partner-thanks-next'\)\.hidden = true;/, "must hide the 'will reach out' copy");
  assert.match(thanks, /getElementById\('vjs-partner-thanks-title'\)\.textContent = 'We received your enquiry\.'/);
  assert.match(thanks, /mailto:/);
});

test("footer report: contact_saved:false stays in the dialog with a role=alert note instead of redirecting", () => {
  const f = read("_includes/vjstv-footer.html");
  const i = f.indexOf("if (result.contact_saved === false) {");
  assert.ok(i > 0, "report handler ignores contact_saved");
  const j = f.indexOf("window.location.href = '/thank-you/report/';");
  assert.ok(i < j, "contact_saved check must run before the redirect");
  const block = f.slice(i, j);
  assert.match(block, /return;/);
  assert.match(block, /submit@vjstv\.com/);
  assert.match(block, /mailto:/);
  assert.match(block, /couldn’t store your contact address/);
  assert.match(f, /id="report-error-global" class="vjstv-report-error" role="alert"/);
});

test("footer shows no always-on live indicator (live cues need a verified stream)", () => {
  const footer = read("_includes/vjstv-footer.html");
  assert.ok(!/vjstv-live-indicator|vjs-live-dot/.test(footer), "footer must not render a pulsing live dot on every page");
  assert.match(footer, /<a href="\/live">Live channels<\/a>/);
});
