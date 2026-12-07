#!/usr/bin/env node
// scripts/check-responsive.mjs
// ---------------------------------------------------------------------------
// Browser checks for the built site (not part of `npm test`: needs Chromium).
//
//   bundle exec jekyll build
//   node scripts/check-responsive.mjs [siteDir=_site] [options]
//
// Serves the build with a tiny static server (Jekyll pretty URLs, 404.html
// fallback), opens each key route at 320/390/768/1024/1440/1920px and reports:
//
//   overflow   document wider than the viewport (scrollWidth > innerWidth)
//              plus the outermost elements that stick out
//   focus      Tab x10 from the top of the page (a temporary tabindex=-1 node
//              at the start of <body> resets the starting point, so autofocus
//              does not skip the header): every focused element must look
//              different from its blurred state (outline, box-shadow, border,
//              background, colour, text decoration or ::before/::after of the
//              element, or outline/box-shadow/border/background of its parent
//              or grandparent; transparent outlines and shadows do not count),
//              have a non-zero box inside the viewport, and must not sit under
//              another element (e.g. the sticky header) per elementFromPoint.
//              Smooth scrolling is switched off during the walk and each stop
//              is measured once scrolling has settled. An <iframe> stop is
//              recorded as "iframe (indicator not measurable)", not as a
//              failure, and the walk resumes after it; a Tab that leaves focus
//              on the same element is not counted as another stop
//   motion     with reducedMotion:'reduce': CSS animations still running,
//              autoplaying <video>s and continuous requestAnimationFrame loops
//              (390 and 1440 px only)
//   cls        sum of layout-shift entries without recent input during load
//              (+1.5 s settle)
//
// External requests are blocked by default (deterministic, no network), so
// web fonts fall back to local fonts. Pass --allow-external to load them.
//
// Options:
//   --routes /a/,/b/   override route list      --widths 320,1440
//   --json             JSON to stdout           --out file.json  write JSON
//   --shots DIR        screenshot overflow cases (worst first)
//   --max-shots N      default 8                --tabs N         default 10
//   --concurrency N    default 4                --port N         default 0 (random)
//   --strict           exit 1 when any overflow/focus/motion issue is found
//
// Playwright is resolved with require('playwright'); nothing is installed.
// ---------------------------------------------------------------------------
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync, existsSync, statSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join, extname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTarget } from "./check-site.mjs";

const require = createRequire(import.meta.url);

export const WIDTHS = [320, 390, 768, 1024, 1440, 1920];
export const MOTION_WIDTHS = [390, 1440];
export const HEIGHT = 900;
export const CLS_POOR = 0.1;
// requestAnimationFrame callbacks per second treated as a continuous loop.
export const RAF_LOOP = 30;
// Focus problem: nothing visible changes between the focused and the blurred state.
export const NO_INDICATOR = "no visible focus indicator";
// Focus inside an embedded frame: its own document draws (or not) the indicator.
export const FRAME_INDICATOR = "iframe (indicator not measurable)";
// Elements whose focus lives in a nested browsing context.
const FRAME_TAGS = ["IFRAME", "FRAME", "OBJECT", "EMBED"];
// Walk-wide style: scroll-into-view on focus must not animate (Bootstrap sets
// :root{scroll-behavior:smooth}), or geometry is measured mid-scroll.
const WALK_STYLE = "*,*::before,*::after{scroll-behavior:auto !important}";

export const STATIC_ROUTES = [
  "/", "/live/", "/events/", "/artists/", "/projects/", "/studios/", "/technology/",
  "/search/?query=TouchDesigner", "/marketplace/", "/submit/", "/partners/", "/sponsors/",
  "/countries/", "/free-loops/", "/terms/",
];
// One detail page of each type, discovered from the build (first by name).
export const DETAIL_DIRS = ["artists", "projects", "studios", "technology", "events", "marketplace"];

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".xml": "application/xml",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".mp4": "video/mp4", ".webm": "video/webm", ".txt": "text/plain; charset=utf-8",
};

export function detailRoutes(siteDir) {
  const out = [];
  for (const dir of DETAIL_DIRS) {
    const full = join(siteDir, dir);
    if (!existsSync(full)) continue;
    const f = readdirSync(full).filter((n) => /^[a-z0-9][a-z0-9-]*\.html$/.test(n) && n !== "index.html").sort()[0];
    if (f) out.push(`/${dir}/${f.replace(/\.html$/, "")}`);
  }
  return out;
}

export function serveSite(siteDir, port = 0) {
  const exists = (rel) => {
    const p = join(siteDir, rel);
    return existsSync(p) && statSync(p).isFile();
  };
  const server = createServer((req, res) => {
    let path = "/";
    try { path = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { /* keep "/" */ }
    if (path.includes("..")) { res.writeHead(400); res.end(); return; }
    const target = resolveTarget(path, exists);
    const file = target || (exists("404.html") ? "404.html" : null);
    if (!file) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(target ? 200 : 404, { "content-type": TYPES[extname(file).toLowerCase()] || "application/octet-stream" });
    res.end(readFileSync(join(siteDir, file)));
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}

// ---------------------------------------------------------------- in-page probes
const INIT_SCRIPT = () => {
  window.__cls = 0;
  window.__clsSources = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        window.__cls += e.value;
        for (const s of e.sources || []) if (s.node && s.node.nodeType === 1) window.__clsSources.push([s.node, e.value]);
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch { /* unsupported */ }
  window.__raf = 0;
  const raf = window.requestAnimationFrame;
  window.requestAnimationFrame = function (cb) { window.__raf++; return raf.call(window, cb); };
};

function selectorFn() {
  window.__sel = (el) => {
    const parts = [];
    let e = el;
    for (let d = 0; e && e.nodeType === 1 && d < 4; d++) {
      let s = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(s + "#" + e.id); break; }
      const cls = [...e.classList].filter((c) => !/^(active|show|open)$/.test(c)).slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
      parts.unshift(s);
      e = e.parentElement;
    }
    return parts.join(" > ");
  };
}

function probeOverflow() {
  const vw = window.innerWidth;
  const doc = document.documentElement;
  const scrollWidth = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0);
  const before = window.scrollX;
  window.scrollTo(100000, window.scrollY);
  const scrollable = window.scrollX > 0;
  window.scrollTo(before, window.scrollY);
  const result = { vw, scrollWidth, overflowPx: Math.max(0, scrollWidth - vw), scrollable, offenders: [] };
  if (scrollWidth <= vw + 1) return result;
  const clipped = (el) => {
    for (let p = el.parentElement; p && p !== document.body && p !== doc; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.position === "fixed") return true;
      if (/(hidden|clip|auto|scroll)/.test(cs.overflowX)) return true;
    }
    return false;
  };
  const sticks = (el) => {
    const r = el.getBoundingClientRect();
    // Only the right edge widens the document (negative-left content such as
    // visually-hidden labels at left:-9999px never creates a scrollbar).
    return r.width > 0 && r.height > 0 && r.right > vw + 1;
  };
  const all = document.body ? document.body.querySelectorAll("*") : [];
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.position === "fixed" || cs.visibility === "hidden" || cs.display === "none") continue;
    if (!sticks(el)) continue;
    if (el.parentElement && el.parentElement !== document.body && sticks(el.parentElement)) continue;
    if (clipped(el)) continue;
    const r = el.getBoundingClientRect();
    result.offenders.push({ selector: window.__sel(el), right: Math.round(r.right), left: Math.round(r.left), width: Math.round(r.width) });
    el.setAttribute("data-overflow-offender", "");
    if (result.offenders.length >= 8) break;
  }
  return result;
}

// Runs in the page right after a Tab press. It reads the focused element's
// styles, then blurs it (with transitions switched off) and reads them again:
// only a VISIBLE difference counts as a focus indicator (WCAG 2.4.7). A
// resting card shadow that does not change, or "outline: 2px solid
// transparent", is not one. Blurring keeps Chromium's sequential focus
// starting point on the element, so the next Tab continues the walk.
// Frames are not blurred: blurring a focused <iframe> leaves the starting
// point in front of it, so every later Tab would re-enter the same frame.
// The caller moves the starting point past the frame instead.
function probeFocus(frameTags) {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return { none: true };
  const repeat = el === window.__lastFocus;
  window.__lastFocus = el;
  const frame = frameTags.includes(el.tagName);
  const alpha = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c || "");
    if (!m) return c && c !== "transparent" ? 1 : 0;
    const p = m[1].split(/[\s,/]+/).filter(Boolean);
    return p.length > 3 ? parseFloat(p[3]) : 1;
  };
  const shadowVisible = (v) => !!v && v !== "none" && (v.match(/rgba?\([^)]+\)/g) || ["rgb(0,0,0)"]).some((c) => alpha(c) > 0);
  const snap = (node, pseudo, full) => {
    if (!node) return {};
    const cs = getComputedStyle(node, pseudo);
    if (pseudo && (cs.content === "none" || cs.content === "normal")) return {}; // not rendered
    const o = {
      outline: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 && alpha(cs.outlineColor) > 0
        ? `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor} offset ${cs.outlineOffset}` : "none",
      "box-shadow": shadowVisible(cs.boxShadow) ? cs.boxShadow : "none",
      border: ["Top", "Right", "Bottom", "Left"].map((s) => {
        const w = parseFloat(cs[`border${s}Width`]);
        return w > 0 && cs[`border${s}Style`] !== "none" && alpha(cs[`border${s}Color`]) > 0 ? `${w} ${cs[`border${s}Style`]} ${cs[`border${s}Color`]}` : "-";
      }).join(" / "),
      "background-color": alpha(cs.backgroundColor) > 0 ? cs.backgroundColor : "transparent",
    };
    if (full) {
      o["background-image"] = cs.backgroundImage;
      o.color = cs.color;
      o["text-decoration"] = `${cs.textDecorationLine} ${cs.textDecorationColor}`;
      if (pseudo) o.content = cs.content;
    }
    return o;
  };
  const targets = () => [
    ["", snap(el, null, true)],
    ["::before ", snap(el, "::before", true)],
    ["::after ", snap(el, "::after", true)],
    ["parent ", snap(el.parentElement, null, false)],
    ["grandparent ", snap(el.parentElement && el.parentElement.parentElement, null, false)],
  ];

  const r = el.getBoundingClientRect();
  const sized = r.width > 0 && r.height > 0;
  const inView = r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
  let covered = null;
  if (sized && inView) {
    const cx = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2));
    const cy = Math.min(window.innerHeight - 1, Math.max(0, r.top + Math.min(r.height / 2, 8)));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      let cover = hit;
      for (let p = hit; p && p !== document.body; p = p.parentElement) {
        const pos = getComputedStyle(p).position;
        if (pos === "fixed" || pos === "sticky") { cover = p; break; }
      }
      covered = window.__sel(cover);
    }
  }
  const label = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("title") || el.getAttribute("href") || "").replace(/\s+/g, " ").trim().slice(0, 40);
  const selector = window.__sel(el);
  if (repeat || frame) return { selector, label, sized, inView, covered, changes: [], repeat, frame };

  const kill = document.createElement("style");
  kill.textContent = "*,*::before,*::after{transition:none !important;scroll-behavior:auto !important}";
  document.head.appendChild(kill);
  const focused = targets();
  el.blur();
  const rest = targets();
  kill.remove();

  const changes = [];
  focused.forEach(([prefix, f], i) => {
    const b = rest[i][1];
    for (const k of Object.keys(f)) {
      if (f[k] === b[k]) continue;
      // A property that turns invisible on focus is not an indicator.
      if ((k === "outline" || k === "box-shadow") && f[k] === "none") continue;
      if (k === "background-color" && f[k] === "transparent") continue;
      changes.push(`${prefix}${k}${k === "outline" ? " " + f[k] : ""}`);
    }
  });
  return { selector, label, sized, inView, covered, changes };
}

// Moves the sequential focus starting point just past the focused element by
// focusing a temporary tabindex=-1 node inserted after it (removed after the
// next Tab), without scrolling.
function skipPastFocused() {
  const el = document.activeElement;
  if (!el || el === document.body) return;
  const anchor = document.createElement("span");
  anchor.setAttribute("data-focus-walk-anchor", "");
  anchor.tabIndex = -1;
  anchor.style.cssText = "position:absolute;width:1px;height:1px;overflow:hidden";
  el.after(anchor);
  anchor.focus({ preventScroll: true });
}

// Resolves once the focused element and the window stop moving: the same
// scroll position and box across two animation frames (max 1 s).
function settleScroll() {
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const pos = () => {
    const el = document.activeElement;
    const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0, left: 0 };
    return `${window.scrollX},${window.scrollY},${Math.round(r.top)},${Math.round(r.left)}`;
  };
  const until = performance.now() + 1000;
  return (async () => {
    let last = pos();
    let stable = 0;
    while (stable < 2 && performance.now() < until) {
      await frame();
      const now = pos();
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
  })();
}

// A Tab stop that counts (not "nothing focused", not the same element again).
export const isStop = (f) => !f.none && !f.repeat;

function probeMotion() {
  const running = [];
  for (const a of document.getAnimations ? document.getAnimations() : []) {
    if (a.playState !== "running") continue;
    const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : {};
    const endless = t.iterations === Infinity;
    const remaining = (t.endTime || 0) - (a.currentTime || 0);
    if (!endless && remaining < 1000) continue; // short transitions are fine
    const target = a.effect && a.effect.target;
    running.push({
      kind: a.constructor && a.constructor.name,
      name: a.animationName || a.transitionProperty || a.id || "",
      target: target && target.nodeType === 1 ? window.__sel(target) : "",
      endless,
    });
  }
  const videos = [...document.querySelectorAll("video")].filter((v) => !v.paused).map((v) => window.__sel(v));
  return { running, videos };
}

// ---------------------------------------------------------------- runner
async function withPage(ctx, fn) {
  const page = await ctx.newPage();
  try { return await fn(page); } finally { await page.close().catch(() => {}); }
}

async function makeContext(browser, width, { reducedMotion = "no-preference", allowExternal = false, origin }) {
  const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1, reducedMotion });
  await ctx.addInitScript(INIT_SCRIPT);
  await ctx.addInitScript(selectorFn);
  if (!allowExternal) {
    await ctx.route((url) => !url.href.startsWith(origin), (route) => route.abort());
  }
  return ctx;
}

async function gotoSettled(page, url) {
  const res = await page.goto(url, { waitUntil: "load", timeout: 30000 }).catch((e) => ({ error: e }));
  await page.waitForTimeout(1500);
  return res && res.error ? { status: 0, error: String(res.error.message || res.error).split("\n")[0] } : { status: res ? res.status() : 0 };
}

async function checkPage(ctx, origin, route, width, opts) {
  return withPage(ctx, async (page) => {
    const nav = await gotoSettled(page, origin + route);
    const out = { route, width, status: nav.status, error: nav.error || null };
    if (nav.error) return out;
    out.cls = await page.evaluate(() => Math.round(window.__cls * 1000) / 1000);
    out.clsSources = await page.evaluate(() => {
      const m = new Map();
      for (const [n, v] of window.__clsSources) { const s = window.__sel(n); m.set(s, (m.get(s) || 0) + v); }
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([s, v]) => `${s} (${v.toFixed(3)})`);
    });
    out.overflow = await page.evaluate(probeOverflow);
    if (opts.shotsDir && out.overflow.overflowPx > 0) {
      await page.addStyleTag({ content: "[data-overflow-offender]{outline:3px solid #ff00aa !important;outline-offset:-3px !important}" });
      await page.evaluate(() => {
        const el = document.querySelector("[data-overflow-offender]");
        // Vertical scroll only: scrollIntoView would also scroll the clipped
        // overflow sideways and hide the defect being photographed.
        if (el) window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight / 2));
      });
      await page.waitForTimeout(900); // scroll-reveal effects
      out._shot = await page.screenshot({ fullPage: false });
    }
    // Focus walk from the top of the document. blur() alone would leave the
    // sequential focus starting point on an autofocused field (/search/), so
    // focus a temporary tabindex=-1 node at the start of <body> first.
    await page.evaluate((css) => {
      const walk = document.createElement("style");
      walk.textContent = css;
      document.head.appendChild(walk);
      window.scrollTo(0, 0);
      if (document.activeElement) document.activeElement.blur();
      const start = document.createElement("span");
      start.setAttribute("data-focus-walk-anchor", "");
      start.tabIndex = -1;
      start.style.cssText = "position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden";
      document.body.prepend(start);
      start.focus({ preventScroll: true });
    }, WALK_STYLE);
    out.focus = [];
    for (let i = 0; i < opts.tabs; i++) {
      await page.keyboard.press("Tab");
      await page.evaluate(() => { for (const a of document.querySelectorAll("[data-focus-walk-anchor]")) a.remove(); });
      // Let focus transitions (e.g. a skip link sliding in) finish, max 600 ms.
      await page.evaluate(() => {
        const el = document.activeElement;
        const anims = el && el.getAnimations ? el.getAnimations() : [];
        return Promise.race([
          Promise.all(anims.map((a) => a.finished.catch(() => {}))),
          new Promise((r) => setTimeout(r, 600)),
        ]);
      });
      await page.evaluate(settleScroll);
      await page.waitForTimeout(50);
      const f = await page.evaluate(probeFocus, FRAME_TAGS);
      if (f.none) { out.focus.push({ step: i + 1, none: true }); continue; }
      if (f.repeat || f.frame) await page.evaluate(skipPastFocused);
      if (f.repeat) { out.focus.push({ step: i + 1, selector: f.selector, repeat: true }); continue; }
      const problems = [];
      if (!f.frame && !f.changes.length) problems.push(NO_INDICATOR);
      if (!f.sized) problems.push("zero-size");
      else if (!f.inView) problems.push("outside viewport");
      if (f.covered) problems.push(`covered by ${f.covered}`);
      out.focus.push({ step: i + 1, selector: f.selector, label: f.label, indicator: f.frame ? FRAME_INDICATOR : f.changes.join("; "), ...(f.frame ? { frame: true } : {}), problems });
    }
    return out;
  });
}

async function checkMotion(ctx, origin, route, width) {
  return withPage(ctx, async (page) => {
    const nav = await gotoSettled(page, origin + route);
    if (nav.error) return { route, width, error: nav.error };
    const r0 = await page.evaluate(() => window.__raf);
    await page.waitForTimeout(1000);
    const r1 = await page.evaluate(() => window.__raf);
    const m = await page.evaluate(probeMotion);
    return { route, width, rafPerSecond: r1 - r0, ...m };
  });
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

export async function run(opts) {
  const { chromium } = require("playwright");
  const server = await serveSite(opts.site, opts.port);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const routes = opts.routes || [...STATIC_ROUTES.slice(0, 7), ...detailRoutes(opts.site), ...STATIC_ROUTES.slice(7)];
  try {
    const contexts = new Map();
    for (const w of opts.widths) contexts.set(w, await makeContext(browser, w, { allowExternal: opts.allowExternal, origin }));
    const jobs = [];
    for (const route of routes) for (const w of opts.widths) jobs.push([route, w]);
    const pages = await pool(jobs, opts.concurrency, ([route, w]) => checkPage(contexts.get(w), origin, route, w, opts));
    for (const c of contexts.values()) await c.close();

    const motionCtx = new Map();
    for (const w of MOTION_WIDTHS.filter((w) => opts.widths.includes(w)).concat(opts.widths.some((w) => MOTION_WIDTHS.includes(w)) ? [] : [opts.widths[0]])) {
      motionCtx.set(w, await makeContext(browser, w, { reducedMotion: "reduce", allowExternal: opts.allowExternal, origin }));
    }
    const mjobs = [];
    for (const route of routes) for (const w of motionCtx.keys()) mjobs.push([route, w]);
    const motion = await pool(mjobs, opts.concurrency, ([route, w]) => checkMotion(motionCtx.get(w), origin, route, w));
    for (const c of motionCtx.values()) await c.close();

    // Screenshots of the worst overflow cases.
    const shots = [];
    if (opts.shotsDir) {
      mkdirSync(opts.shotsDir, { recursive: true });
      // Worst first, one shot per (width, first offender) so a template-wide
      // defect does not fill every slot.
      const seenShot = new Set();
      const worst = pages.filter((p) => p._shot)
        .sort((a, b) => b.overflow.overflowPx - a.overflow.overflowPx)
        .filter((p) => {
          const key = `${p.width}|${(p.overflow.offenders[0] || {}).selector || p.route}`;
          if (seenShot.has(key)) return false;
          seenShot.add(key);
          return true;
        })
        .slice(0, opts.maxShots);
      for (const p of worst) {
        const name = `overflow-${p.width}-${(p.route.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "home")}.png`;
        writeFileSync(join(opts.shotsDir, name), p._shot);
        shots.push(join(opts.shotsDir, name));
      }
    }
    for (const p of pages) delete p._shot;
    return { origin: "local:" + opts.site, widths: opts.widths, routes, pages, motion, shots, summary: summarize(pages, motion) };
  } finally {
    await browser.close();
    server.close();
  }
}

export function summarize(pages, motion) {
  const s = {
    checks: pages.length,
    errors: pages.filter((p) => p.error || p.status >= 400).map((p) => `${p.route}@${p.width} ${p.error || p.status}`),
    overflow: pages.filter((p) => p.overflow && p.overflow.overflowPx > 0).length,
    overflowScrollable: pages.filter((p) => p.overflow && p.overflow.overflowPx > 0 && p.overflow.scrollable).length,
    focusStops: 0, focusFrames: 0, focusNoIndicator: 0, focusCovered: 0, focusOffscreen: 0,
    clsPoor: pages.filter((p) => p.cls > CLS_POOR).length,
    clsMax: Math.max(0, ...pages.map((p) => p.cls || 0)),
    motionRoutes: motion.filter((m) => (m.running && m.running.length) || (m.videos && m.videos.length) || m.rafPerSecond >= RAF_LOOP).length,
  };
  for (const p of pages) for (const f of p.focus || []) {
    if (!isStop(f)) continue;
    s.focusStops++;
    if (f.frame) s.focusFrames++;
    if (f.problems.includes(NO_INDICATOR)) s.focusNoIndicator++;
    if (f.problems.some((x) => x.startsWith("covered"))) s.focusCovered++;
    if (f.problems.includes("outside viewport") || f.problems.includes("zero-size")) s.focusOffscreen++;
  }
  return s;
}

export function formatTable(result) {
  const L = [];
  const widths = result.widths;
  const pad = (s, n) => String(s).padEnd(n);
  const RW = Math.max(30, ...result.routes.map((r) => r.length + 2));
  L.push(`check-responsive: ${result.routes.length} routes x ${widths.length} widths (${result.origin})`);
  L.push("");
  L.push("Horizontal overflow in px (0 = none; * = page scrolls sideways; without * the extra width is clipped by overflow-x:hidden, so content past the edge is unreachable)");
  L.push(pad("route", RW) + widths.map((w) => pad(w, 8)).join(""));
  for (const route of result.routes) {
    L.push(pad(route, RW) + widths.map((w) => {
      const p = result.pages.find((x) => x.route === route && x.width === w);
      if (!p || p.error) return pad("ERR", 8);
      const o = p.overflow.overflowPx;
      return pad(o ? `${o}${p.overflow.scrollable ? "*" : ""}` : "0", 8);
    }).join(""));
  }
  L.push("");
  L.push("CLS during load (poor > 0.1)");
  L.push(pad("route", RW) + widths.map((w) => pad(w, 8)).join(""));
  for (const route of result.routes) {
    L.push(pad(route, RW) + widths.map((w) => {
      const p = result.pages.find((x) => x.route === route && x.width === w);
      return pad(!p || p.error ? "ERR" : p.cls, 8);
    }).join(""));
  }
  L.push("");
  L.push("Focus problems (first 10 Tab stops; no-indicator / covered / off-screen)");
  L.push(pad("route", RW) + widths.map((w) => pad(w, 8)).join(""));
  for (const route of result.routes) {
    L.push(pad(route, RW) + widths.map((w) => {
      const p = result.pages.find((x) => x.route === route && x.width === w);
      if (!p || p.error) return pad("ERR", 8);
      const f = (p.focus || []).filter(isStop);
      const a = f.filter((x) => x.problems.includes(NO_INDICATOR)).length;
      const b = f.filter((x) => x.problems.some((y) => y.startsWith("covered"))).length;
      const c = f.filter((x) => x.problems.includes("outside viewport") || x.problems.includes("zero-size")).length;
      return pad(`${a}/${b}/${c}`, 8);
    }).join(""));
  }
  L.push("");
  L.push("Reduced motion (reducedMotion: 'reduce')");
  for (const m of result.motion) {
    if (m.error) { L.push(`  ${m.route}@${m.width}: ERR ${m.error}`); continue; }
    const bits = [];
    if (m.running.length) bits.push(`${m.running.length} running animation(s): ${[...new Set(m.running.map((r) => `${r.name || r.kind} on ${r.target}`))].slice(0, 3).join("; ")}`);
    if (m.videos.length) bits.push(`${m.videos.length} autoplaying video(s)`);
    if (m.rafPerSecond >= RAF_LOOP) bits.push(`requestAnimationFrame loop ~${m.rafPerSecond}/s`);
    else if (m.rafPerSecond > 5) bits.push(`(info) requestAnimationFrame activity ~${m.rafPerSecond}/s`);
    if (bits.length) L.push(`  ${m.route}@${m.width}: ${bits.join(" | ")}`);
  }
  L.push("");
  L.push("Worst overflow offenders");
  const worst = result.pages.filter((p) => p.overflow && p.overflow.overflowPx > 0).sort((a, b) => b.overflow.overflowPx - a.overflow.overflowPx).slice(0, 12);
  for (const p of worst) {
    L.push(`  ${p.route}@${p.width} +${p.overflow.overflowPx}px: ${p.overflow.offenders.slice(0, 3).map((o) => `${o.selector} [${o.left}..${o.right}]`).join(", ") || "(clipped descendants only)"}`);
  }
  L.push("");
  L.push("Focus problem samples");
  const seen = new Set();
  for (const p of result.pages) for (const f of p.focus || []) {
    if (!isStop(f) || !f.problems.length) continue;
    const key = `${f.selector}|${f.problems.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > 15) break;
    L.push(`  ${p.route}@${p.width} tab ${f.step}: ${f.selector} "${f.label}" -> ${f.problems.join(", ")}`);
  }
  const s = result.summary;
  L.push("");
  L.push(`summary: ${s.checks} page loads, ${s.errors.length} load errors, overflow on ${s.overflow} (${s.overflowScrollable} scrollable), ` +
    `focus stops ${s.focusStops} (${s.focusNoIndicator} without indicator, ${s.focusCovered} covered, ${s.focusOffscreen} off-screen, ${s.focusFrames} iframe(s) not measurable), ` +
    `CLS>0.1 on ${s.clsPoor} (max ${s.clsMax}), reduced-motion issues on ${s.motionRoutes} route/width pairs`);
  if (result.shots.length) L.push(`screenshots: ${result.shots.join(", ")}`);
  return L.join("\n");
}

function parseArgs(argv) {
  const o = { site: "_site", widths: WIDTHS, json: false, out: null, shotsDir: null, maxShots: 8, tabs: 10, concurrency: 4, port: 0, routes: null, strict: false, allowExternal: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--shots") o.shotsDir = argv[++i];
    else if (a === "--max-shots") o.maxShots = Number(argv[++i]);
    else if (a === "--tabs") o.tabs = Number(argv[++i]);
    else if (a === "--concurrency") o.concurrency = Number(argv[++i]);
    else if (a === "--port") o.port = Number(argv[++i]);
    else if (a === "--widths") o.widths = argv[++i].split(",").map(Number).filter(Boolean);
    else if (a === "--routes") o.routes = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--strict") o.strict = true;
    else if (a === "--allow-external") o.allowExternal = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (!a.startsWith("--")) o.site = a;
  }
  return o;
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
    const end = lines.findIndex((l, i) => i > 2 && l.startsWith("// ---"));
    console.log(lines.slice(3, end).map((l) => l.slice(3)).join("\n"));
    process.exit(0);
  }
  if (!existsSync(join(opts.site, "index.html"))) {
    console.error(`check-responsive: no build at ${opts.site}; run bundle exec jekyll build`);
    process.exit(2);
  }
  const result = await run(opts);
  if (opts.out) writeFileSync(opts.out, JSON.stringify(result, null, 2) + "\n");
  const s = result.summary;
  const bad = s.errors.length + s.overflow + s.focusNoIndicator + s.focusCovered + s.motionRoutes;
  const code = opts.strict && bad > 0 ? 1 : 0;
  // Exit only once stdout has flushed: a pipe is asynchronous, and exiting
  // straight after write() would cut the output off at 64 KiB.
  process.stdout.write((opts.json ? JSON.stringify(result, null, 2) : formatTable(result)) + "\n", () => process.exit(code));
}
