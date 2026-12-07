// Regression tests for the shared event-state model (assets/js/vjs-event-state.js)
// and the pages that derive from it. Deterministic: fixed clocks, no network.
// Tests that read _site/ skip when the site has not been built.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const S = require(path.join(ROOT, "assets/js/vjs-event-state.js"));

const AUDIT_NOW = new Date("2026-12-07T15:00:00Z"); // audit day, afternoon in Lyon

function frontMatter(file) {
  const src = fs.readFileSync(file, "utf8");
  const fm = src.split(/^---$/m)[1] || "";
  const get = (k) => {
    const m = fm.match(new RegExp("^" + k + ":\\s*\"?([^\"\\n]*)\"?\\s*$", "m"));
    return m ? m[1].trim() : "";
  };
  return {
    file: path.basename(file),
    title: get("title"),
    date: get("date"),
    end_date: get("end_date") || null,
    timezone: get("timezone"),
    time: get("time"),
    event_type: get("event_type"),
    website: get("website"),
    stream_status: get("stream_status"),
    replay_url: get("replay_url"),
    body: src.split(/^---$/m).slice(2).join("---"),
  };
}
const EVENTS = fs
  .readdirSync(path.join(ROOT, "_events"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => frontMatter(path.join(ROOT, "_events", f)));
const byFile = (f) => EVENTS.find((e) => e.file === f);
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const siteFile = (p) => path.join(ROOT, "_site", p);

// ---------------------------------------------------------------- model ---

test("Lyon Fête des Lumières on 2026-12-07 is running, day 3 of 4 (audit: labelled Past)", () => {
  const lyon = byFile("fete-des-lumieres-2026.md");
  assert.equal(lyon.end_date, "2026-12-08");
  assert.equal(lyon.timezone, "Europe/Paris");
  assert.match(lyon.body, /December 5–8, 2026/, "end date comes from the event's own copy");
  const s = S.classify(lyon, AUDIT_NOW);
  assert.equal(s.state, "running");
  assert.equal(s.dayIndex, 3);
  assert.equal(s.dayCount, 4);
  assert.match(s.label, /day 3 of 4/);
});

test("boundaries are computed in the event timezone", () => {
  const ev = { date: "2026-12-05", end_date: "2026-12-08", timezone: "Europe/Paris" };
  // first day starts at 00:00 Paris = 23:00Z the day before
  assert.equal(S.classify(ev, new Date("2026-12-04T22:59:00Z")).state, "scheduled");
  const first = S.classify(ev, new Date("2026-12-04T23:00:00Z"));
  assert.equal(first.state, "running");
  assert.equal(first.dayIndex, 1);
  // last day 23:59 Paris = 22:59Z
  const last = S.classify(ev, new Date("2026-12-08T22:59:00Z"));
  assert.equal(last.state, "running");
  assert.equal(last.dayIndex, 4);
  // day after end
  assert.equal(S.classify(ev, new Date("2026-12-08T23:00:00Z")).state, "ended");
  assert.equal(S.classify(ev, new Date("2026-12-09T12:00:00Z")).state, "ended");
});

test("timezone defaults to UTC; single-day events run only on their day", () => {
  const ev = { date: "2026-12-10" };
  assert.equal(S.classify(ev, new Date("2026-12-09T23:59:59Z")).state, "scheduled");
  assert.equal(S.classify(ev, new Date("2026-12-10T00:00:00Z")).label, "Running today");
  assert.equal(S.classify(ev, new Date("2026-12-11T00:00:00Z")).state, "ended");
  // an invalid zone falls back to UTC rather than throwing
  assert.equal(S.classify({ date: "2026-12-10", timezone: "Mars/Olympus" }, new Date("2026-12-10T01:00:00Z")).state, "running");
});

test("all 2027 events are scheduled on the audit day; 2024/2025 events are ended", () => {
  const y2027 = EVENTS.filter((e) => e.date.startsWith("2027"));
  assert.ok(y2027.length >= 8, "expected the 2027 calendar on main");
  for (const e of y2027) assert.equal(S.classify(e, AUDIT_NOW).state, "scheduled", e.file);
  for (const e of EVENTS.filter((e) => /^202[45]/.test(e.date))) {
    assert.equal(S.classify(e, AUDIT_NOW).state, "ended", e.file);
  }
});

test("nothing is live without an explicit verified stream_status (audit: two fake LIVE NOW sessions)", () => {
  const g = S.group(EVENTS, AUDIT_NOW);
  assert.equal(g.live.length, 0);
  assert.ok(EVENTS.every((e) => !e.stream_status), "no event declares stream_status today");
  assert.deepEqual(g.running.map((r) => r.event.file), ["fete-des-lumieres-2026.md"]);
  const flagged = { date: "2026-12-07", stream_status: "live", event_type: "Live Stream" };
  assert.equal(S.classify(flagged, AUDIT_NOW).state, "live");
  // a stale flag on a finished event does not make it live
  assert.equal(S.classify({ ...flagged, date: "2025-04-15" }, AUDIT_NOW).state, "ended");
});

test("continuous channels are playlists, never live", () => {
  const s = S.classify({ continuous: true, stream_status: "live" }, AUDIT_NOW);
  assert.equal(s.state, "playlist");
});

test("replay availability", () => {
  assert.deepEqual(S.replayInfo({}), { available: false, label: "No replay published", url: null });
  assert.equal(S.replayInfo({ replay_url: "https://example.org/r" }).label, "Replay available");
  for (const e of EVENTS.filter(S.isStream)) {
    assert.equal(S.classify(e, AUDIT_NOW).replay.label, "No replay published", e.file);
  }
});

test("Next Broadcast never returns a past date; no countdown without date+time+tz", () => {
  // audit: Live's Next Broadcast read Apr 15, 2025
  assert.equal(S.nextBroadcast(EVENTS, AUDIT_NOW), null);
  const past = { date: "2025-04-15", time: "20:00 CET", timezone: "Europe/Berlin", event_type: "Live Stream" };
  assert.equal(S.nextBroadcast([past], AUDIT_NOW), null);

  const noTz = { date: "2027-01-20", time: "21:00", event_type: "Live Stream" };
  const nb = S.nextBroadcast([noTz], AUDIT_NOW);
  assert.equal(nb.status.state, "scheduled");
  assert.equal(nb.countdown, false);
  assert.equal(nb.start, null);

  const full = { date: "2027-01-20", time: "21:00 CET", timezone: "Europe/Berlin", event_type: "Live Stream" };
  const nb2 = S.nextBroadcast([full, noTz], AUDIT_NOW);
  assert.equal(nb2.countdown, true);
  assert.equal(nb2.start.toISOString(), "2027-01-20T20:00:00.000Z");
  // summer time is handled too
  assert.equal(S.startInstant({ date: "2027-07-01", time: "21:00", timezone: "Europe/Berlin" }).toISOString(), "2027-07-01T19:00:00.000Z");
  // festivals are not broadcasts
  assert.equal(S.nextBroadcast([{ ...full, event_type: "Festival" }], AUDIT_NOW), null);
});

test("formatRange renders inclusive ranges", () => {
  assert.equal(S.formatRange({ date: "2026-12-05", end_date: "2026-12-08" }), "Dec 5–8, 2026");
  assert.equal(S.formatRange({ date: "2026-12-30", end_date: "2027-01-06" }), "Dec 30, 2026 – Jan 6, 2027");
  assert.equal(S.formatRange({ date: "2026-12-10" }, true), "December 10, 2026");
});

test("stream events whose website is /live are recognised as self links (audit: Session 001 looped to /live)", () => {
  assert.equal(S.isSelfLiveLink("https://vjstv.com/live"), true);
  assert.equal(S.isSelfLiveLink("/live/"), true);
  assert.equal(S.isSelfLiveLink("https://mutek.org"), false);
  assert.equal(S.isSelfLiveLink(byFile("vjs-tv-live-01.md").website), true);
});

test("end_date is only added where the event body states it and is never before date", () => {
  for (const e of EVENTS) {
    if (!e.end_date) continue;
    assert.ok(e.end_date >= e.date, e.file);
  }
  for (const e of EVENTS) {
    if (e.timezone) assert.doesNotThrow(() => new Intl.DateTimeFormat("en", { timeZone: e.timezone }), e.file);
  }
});

// --------------------------------------------------------- page sources ---

test("home strip has no hard-coded LIVE NOW and derives state from the model", () => {
  const src = read("index.html");
  assert.doesNotMatch(src, />\s*LIVE NOW\s*</, "no static LIVE NOW label");
  assert.match(src, /event-data\.html/);
  assert.match(src, /VJSEventState/);
  // schedule popover empty state offers more than "View All Events"
  assert.match(src, /No upcoming events published/);
  assert.match(src, /\/live\/#ch2/);
});

test("home featured player only embeds documented Vimeo IDs and keeps the project link on mobile", () => {
  const src = read("index.html");
  assert.doesNotMatch(src, /where_exp:\s*"p",\s*"p\.vimeo_id"\s*%\}/, "empty-string vimeo_id must not pass the filter");
  assert.doesNotMatch(src, /\.vjs-hero-chyron-project\s*\{\s*display:\s*none/);
  const catmac = read("_vjs/catmac.md");
  assert.match(catmac, /vimeo: "https:\/\/vimeo\.com\/catmacvisuals"/);
});

test("live page: no raw YouTube IDs as titles, CH.3 copy matches what plays, honest Next Broadcast", () => {
  const src = read("live/index.html");
  assert.doesNotMatch(src, /title:\s*v\.id|title \|\| v\.id|data\.title \|\| v\.id/, "never fall back to the video id");
  assert.doesNotMatch(src, /Tutorials/i, "CH.3 must not promise tutorials that are not in its playlist");
  assert.match(src, /Soyuz/);
  assert.match(src, /No VJs TV live broadcast confirmed/);
  assert.doesNotMatch(src, /id="lcd-days"[^>]*>--</, "no dashed countdown placeholder");
  assert.match(src, /Open on YouTube/);
});

test("event detail layout hides looping /live website link for stream events", () => {
  const src = read("_layouts/vjs-detail.html");
  assert.match(src, /event-status\.html/);
  assert.match(src, /event-actions\.html/);
  const actions = read("_includes/event-actions.html");
  assert.match(actions, /No replay published/);
});

// ----------------------------------------------------------- built site ---

test("built events page: grouped, filters collapsed, no empty studio filter, aria-live count", (t) => {
  const f = siteFile("events/index.html");
  if (!fs.existsSync(f)) return t.skip("_site not built");
  const html = fs.readFileSync(f, "utf8");
  assert.match(html, /Running now/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /More filters/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /id="studio-select"/, "studio filter had zero options");
  assert.match(html, /No events match your filters/);
  assert.match(html, /No upcoming events published/);
});

test("built Session 001 page has no Visit Website loop to /live", (t) => {
  const f = siteFile("events/vjs-tv-live-01.html");
  if (!fs.existsSync(f)) return t.skip("_site not built");
  const html = fs.readFileSync(f, "utf8");
  assert.doesNotMatch(html, /href="https:\/\/vjstv\.com\/live"[^>]*>Visit Website/);
  assert.match(html, /No replay published/);
});

test("built home pool has no project without a Vimeo id", (t) => {
  const f = siteFile("index.html");
  if (!fs.existsSync(f)) return t.skip("_site not built");
  const html = fs.readFileSync(f, "utf8");
  const pool = html.split("var VJS_PROJECT_POOL")[1].split("];")[0];
  assert.doesNotMatch(pool, /id:\s*""/);
});

test("home stats count countries from the structured artist `country` field, not raw location", (t) => {
  const src = read("index.html");
  assert.doesNotMatch(src, /location \| split: ", " \| last/, "raw-location country count must not ship");
  assert.match(src, /Countries with a profiled artist/);
  assert.doesNotMatch(src, />\s*LIVE BROADCAST\s*</);
  const countries = new Set();
  for (const f of fs.readdirSync(path.join(ROOT, "_vjs")).filter((f) => f.endsWith(".md"))) {
    const m = fs.readFileSync(path.join(ROOT, "_vjs", f), "utf8").match(/^country:\s*"?([^"\n]+)"?/m);
    if (!m) continue;
    let c = m[1].trim();
    if (c === "UK") c = "United Kingdom";
    if (c === "International" || c === "Online") continue;
    countries.add(c);
  }
  const f = siteFile("index.html");
  if (!fs.existsSync(f)) return t.skip("_site not built");
  const html = fs.readFileSync(f, "utf8");
  assert.equal(Number(html.match(/id="stat-countries">(\d+)/)[1]), countries.size);
  assert.doesNotMatch(html, /id="stat-sponsors">0</, "no zero partner stat");
});

test("programmatic event lists use the shared state card (by-country/by-type were labelled by build date only)", (t) => {
  const card = read("_includes/cards/event-card.html");
  assert.match(card, /event-card-state\.html/);
  assert.match(card, /vjs-event-state\.js/);
  assert.match(card, /Running now/);
  assert.doesNotMatch(card, /vjs-event-past-badge|"now" \| date/, "no stale build-date-only Past badge");
  assert.match(read("_includes/event-card-state.html"), /data-build-state/);
  const f = siteFile("events/by-type/festival/index.html");
  if (!fs.existsSync(f)) return t.skip("_site not built");
  const html = fs.readFileSync(f, "utf8");
  assert.equal((html.match(/vjs-event-state\.js/g) || []).length, 1, "module loaded once per page");
  assert.match(html, /data-ev-status>(Upcoming|Ended|Day \d+ of \d+|Today)</, "JS-off fallback status rendered");
  const states = [...html.matchAll(/data-build-state="(\w+)"/g)].map((m) => m[1]);
  assert.ok(states.length > 0);
  assert.ok(states.every((s) => ["running", "scheduled", "ended"].includes(s)));
});

test("fragment links into /live resolve (site-integrity: broken-fragment)", () => {
  const live = read("live/index.html");
  const ids = new Set([...live.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const src of ["index.html", "events/index.html"]) {
    for (const m of read(src).matchAll(/href="\/live\/#([^"]+)"/g)) {
      assert.ok(ids.has(m[1]), `${src} links to /live/#${m[1]} but /live has no id="${m[1]}"`);
    }
  }
  for (const m of live.matchAll(/href="#([^"]+)"/g)) {
    const inFooter = read("_includes/vjstv-footer.html").includes(`id="${m[1]}"`);
    assert.ok(ids.has(m[1]) || inFooter, `/live links to #${m[1]} with no target`);
  }
  assert.match(live, /location\.hash\.match\(\/\^#ch\(\[123\]\)\$\/\)/, "#chN opens that channel on load");
});

test("home UI that can print 'Live now' is marked data-live-verified (site-integrity: unverified-live)", () => {
  const src = read("index.html");
  for (const m of src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (/['"]Live now['"]/.test(m[1])) assert.match(m[0], /^<script[^>]*data-live-verified/, "script printing Live now must be marked");
  }
  assert.match(src, /id="vw-strip" data-live-verified/);
});

test("home strip schedule button has a 44x44 target", () => {
  const src = read("index.html");
  assert.match(src, /\.vjs-live-strip\.vw-strip \{ height: 44px !important; \}/);
  assert.match(src, /button\.vw-sched-btn \{[^}]*width: 44px !important; height: 44px !important;/);
});

test("live page has no LIVE BROADCAST badge or pulsing live dot", () => {
  const src = read("live/index.html");
  assert.doesNotMatch(src, /LIVE BROADCAST/);
  assert.doesNotMatch(src, /vjs-live-dot|pgrid-live-indicator|lgpulse/);
});
