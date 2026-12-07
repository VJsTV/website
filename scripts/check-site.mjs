#!/usr/bin/env node
// scripts/check-site.mjs
// ---------------------------------------------------------------------------
// Zero-dependency quality checker for the built Jekyll site (_site/).
//
//   node scripts/check-site.mjs [siteDir] [--json] [--max N] [--origin URL]
//
// It walks every *.html file in the built site (default ./_site) and reports:
//
//   ERRORS (exit code 1)
//     broken-link       internal <a href> / <link href> / sitemap / search.json
//                       URL whose target route does not exist in the build
//     broken-fragment   same-site link with a #fragment that has no matching
//                       id / a[name] on the target page (e.g. /terms#submissions)
//     missing-media     <img src|srcset>, <source src|srcset>, <video poster>,
//                       <script src>, stylesheet, og:image, or CSS url() that
//                       points at a file which is not in the build
//
//   WARNINGS (printed, never change the exit code)
//     dead-control      visible <a href="#"> or javascript: links
//     img-no-dimensions <img> without width+height and without aspect-ratio
//     img-not-lazy      <img> past the fold heuristic without loading="lazy"
//     css-import        @import inside a stylesheet linked from a page, or
//                       inside an inline <style> (render-blocking chain)
//     title-empty       page without a <title> or with an empty one
//     title-duplicate   several pages share the same <title>
//     unverified-live   "LIVE NOW" / "ON AIR" text not inside an element
//                       flagged with data-live-verified (see docs/QUALITY-CHECKS.md)
//
// External links are ignored (no network access). Paths under the Worker's
// dynamic prefixes (/api/, /cdn-cgi/) are not looked up on disk.
//
// The pure helpers are exported so tests/site-integrity.test.mjs can exercise
// them on small fixtures without a build.
// ---------------------------------------------------------------------------
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, sep, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ORIGINS = ["https://vjstv.com", "https://www.vjstv.com", "http://vjstv.com", "http://www.vjstv.com"];
export const DYNAMIC_PREFIXES = ["/api/", "/cdn-cgi/"];
export const ERROR_CATEGORIES = ["broken-link", "broken-fragment", "missing-media"];
export const WARNING_CATEGORIES = [
  "dead-control", "img-no-dimensions", "img-not-lazy", "css-import",
  "title-empty", "title-duplicate", "unverified-live",
];
export const LIVE_CLAIM_RE = /LIVE NOW|ON AIR/i;
// Number of content images (document order) assumed to be above the fold.
export const DEFAULT_FOLD_IMAGES = 2;

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);
const SKIP_SCHEMES = /^(mailto|tel|sms|data|javascript|blob|about|geo|whatsapp|skype|viber|market|intent):/i;

// ---------------------------------------------------------------- entities
const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
export function decodeEntities(s) {
  if (!s || s.indexOf("&") === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const v = NAMED_ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

// ---------------------------------------------------------------- tokenizer
// A small, forgiving HTML tokenizer. It is not a spec-complete parser, but it
// handles quoted/unquoted attributes, comments, doctypes and raw-text elements
// (script/style/textarea/title), which is all these checks need.
export function tokenize(html) {
  const tokens = [];
  const n = html.length;
  let i = 0;
  const isWs = (c) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { tokens.push({ type: "text", text: html.slice(i), pos: i }); break; }
    if (lt > i) tokens.push({ type: "text", text: html.slice(i, lt), pos: i });
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const c1 = html[lt + 1];
    if (c1 === "!" || c1 === "?") {
      const end = html.indexOf(">", lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 80));
    if (!m) { tokens.push({ type: "text", text: "<", pos: lt }); i = lt + 1; continue; }
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();
    let j = lt + m[0].length;
    const attrs = {};
    let selfClosing = false;
    while (j < n) {
      while (j < n && isWs(html[j])) j++;
      if (j >= n) break;
      if (html[j] === ">") { j++; break; }
      if (html[j] === "/" && html[j + 1] === ">") { selfClosing = true; j += 2; break; }
      if (html[j] === "/") { j++; continue; }
      let k = j;
      while (k < n && !isWs(html[k]) && html[k] !== "=" && html[k] !== ">" && !(html[k] === "/" && html[k + 1] === ">")) k++;
      if (k === j) { j++; continue; } // stray "=" etc.
      const attrName = html.slice(j, k).toLowerCase();
      j = k;
      while (j < n && isWs(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && isWs(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const e = html.indexOf(q, j + 1);
          value = html.slice(j + 1, e === -1 ? n : e);
          j = e === -1 ? n : e + 1;
        } else {
          let k2 = j;
          while (k2 < n && !isWs(html[k2]) && html[k2] !== ">") k2++;
          value = html.slice(j, k2);
          j = k2;
        }
      }
      if (!(attrName in attrs)) attrs[attrName] = decodeEntities(value);
    }
    if (closing) {
      tokens.push({ type: "close", name, pos: lt });
      i = j;
      continue;
    }
    tokens.push({ type: "open", name, attrs, selfClosing, pos: lt });
    i = j;
    if (RAW_TEXT_ELEMENTS.has(name) && !selfClosing) {
      const re = new RegExp("</" + name + "\\s*>", "ig");
      re.lastIndex = i;
      const em = re.exec(html);
      const end = em ? em.index : n;
      tokens.push({ type: "text", text: html.slice(i, end), pos: i, raw: true, rawIn: name });
      tokens.push({ type: "close", name, pos: end });
      i = em ? em.index + em[0].length : n;
    }
  }
  return tokens;
}

function isHiddenElement(name, attrs) {
  if (name === "template") return true;
  if ("hidden" in attrs) return true;
  if ((attrs["aria-hidden"] || "").toLowerCase() === "true") return true;
  const style = (attrs.style || "").toLowerCase();
  return /display\s*:\s*none|visibility\s*:\s*hidden/.test(style);
}

function isLiveVerified(attrs) {
  return "data-live-verified" in attrs && String(attrs["data-live-verified"]).toLowerCase() !== "false";
}

// Walks the token stream keeping an ancestor stack with inherited flags.
// visitor.open(token, ctx) / visitor.text(token, ctx); ctx = { stack, hidden, liveVerified, inBody }
export function walk(html, visitor) {
  const tokens = tokenize(html);
  const stack = [];
  const top = () => stack[stack.length - 1];
  for (const t of tokens) {
    if (t.type === "open") {
      const parent = top();
      const hidden = (parent ? parent.hidden : false) || isHiddenElement(t.name, t.attrs);
      const liveVerified = (parent ? parent.liveVerified : false) || isLiveVerified(t.attrs);
      const inBody = (parent ? parent.inBody : false) || t.name === "body";
      const ctx = { stack, hidden, liveVerified, inBody, parent };
      if (visitor.open) visitor.open(t, ctx);
      if (!VOID_ELEMENTS.has(t.name) && !t.selfClosing) {
        stack.push({ name: t.name, attrs: t.attrs, hidden, liveVerified, inBody });
      }
    } else if (t.type === "close") {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name === t.name) { stack.length = k; break; }
      }
    } else if (t.type === "text") {
      const parent = top();
      if (visitor.text) {
        visitor.text(t, {
          stack,
          hidden: parent ? parent.hidden : false,
          liveVerified: parent ? parent.liveVerified : false,
          inBody: parent ? parent.inBody : false,
          parent,
        });
      }
    }
  }
}

// ---------------------------------------------------------------- URL helpers
export function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (pos) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

// srcset: "a.jpg 1x, b.jpg 2x" / "a.jpg 480w,b.jpg 800w" / URLs that contain commas
// are not supported by browsers either unless followed by whitespace.
export function parseSrcset(srcset) {
  const out = [];
  if (!srcset) return out;
  const s = String(srcset);
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && (/\s/.test(s[i]) || s[i] === ",")) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && !/\s/.test(s[j])) j++;
    let url = s.slice(i, j);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      let k = j;
      while (k < n && s[k] !== ",") k++;
      descriptor = s.slice(j, k).trim();
      j = k + 1;
    }
    if (url) out.push({ url, descriptor });
    i = j;
  }
  return out;
}

// URL path the page is served at (used as base for relative references).
export function pageUrlPath(relFile) {
  const p = relFile.split(sep).join("/");
  if (p === "index.html") return "/";
  if (p.endsWith("/index.html")) return "/" + p.slice(0, -"index.html".length);
  return "/" + p;
}

// Classify a raw reference. Returns null for external / non-navigational URLs,
// otherwise { path, hash, query } with a site-absolute, decoded path.
export function toSitePath(ref, basePath = "/", origins = DEFAULT_ORIGINS) {
  if (ref == null) return null;
  let r = String(ref).trim();
  if (!r) return null;
  if (SKIP_SCHEMES.test(r)) return null;
  if (/\{\{|\{%|\$\{/.test(r)) return { path: r, hash: "", query: "", template: true };
  const lower = r.toLowerCase();
  let url;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith("//")) {
      url = new URL(r, "https://vjstv.com");
      const origin = url.origin.toLowerCase();
      if (!origins.map((o) => o.toLowerCase()).includes(origin)) return null;
      if (!/^https?:/.test(lower) && !r.startsWith("//")) return null;
    } else {
      url = new URL(r, "https://site.invalid" + (basePath.startsWith("/") ? basePath : "/" + basePath));
    }
  } catch {
    return { path: r, hash: "", query: "", invalid: true };
  }
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  let hash = url.hash ? url.hash.slice(1) : "";
  try { hash = decodeURIComponent(hash); } catch { /* keep raw */ }
  return { path, hash, query: url.search };
}

// Map a site path to the file Cloudflare/Jekyll would serve, or null.
// Pretty URLs: /x, /x/, /x.html, /x/index.html all resolve.
export function resolveTarget(path, exists) {
  let p = String(path || "/").replace(/^\/+/, "");
  const candidates = [];
  if (p === "") candidates.push("index.html");
  else if (p.endsWith("/")) candidates.push(p + "index.html", p.slice(0, -1) + ".html");
  else candidates.push(p, p + ".html", p + "/index.html");
  for (const c of candidates) if (exists(c)) return c;
  return null;
}

export function isDynamicPath(path, prefixes = DYNAMIC_PREFIXES) {
  return prefixes.some((pre) => path === pre.replace(/\/$/, "") || path.startsWith(pre));
}

// Fragments that browsers handle without a matching id, or that are client
// side routes rather than anchors.
export function isIgnorableFragment(hash) {
  if (!hash) return true;
  if (hash.toLowerCase() === "top") return true;
  if (/^[!/]/.test(hash)) return true;
  if (/[=&]/.test(hash)) return true;
  if (hash.startsWith(":~:")) return true; // text fragments
  return false;
}

export function extractCssUrls(css) {
  const out = [];
  const re = /url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi;
  let m;
  while ((m = re.exec(css))) out.push({ url: m[2].trim(), index: m.index });
  return out;
}

export function findCssImports(css) {
  const out = [];
  const stripped = String(css).replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const re = /@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1/gi;
  let m;
  while ((m = re.exec(stripped))) out.push({ url: m[2], index: m.index });
  return out;
}

// ---------------------------------------------------------------- page analysis
// Pure: analyses one HTML document and returns everything the site-level
// pass needs (references, ids, warnings that need no other pages).
export function analyzeHtml(html, { foldImages = DEFAULT_FOLD_IMAGES } = {}) {
  const lineAt = lineIndex(html);
  const refs = [];
  const ids = new Set();
  const warnings = [];
  const stylesheets = [];
  let title = null;
  let inTitle = false;
  let contentImages = 0;

  const addRef = (kind, attr, url, pos, el) => {
    if (url == null || String(url).trim() === "") return;
    refs.push({ kind, attr, url: String(url).trim(), line: lineAt(pos), el });
  };

  walk(html, {
    open(t, ctx) {
      const a = t.attrs;
      if (a.id) ids.add(a.id);
      if (t.name === "a" && a.name) ids.add(a.name);
      const line = lineAt(t.pos);
      switch (t.name) {
        case "title":
          if (!ctx.stack.some((s) => s.name === "svg")) { inTitle = true; if (title === null) title = ""; }
          break;
        case "a":
        case "area": {
          if (a.href !== undefined) {
            const href = a.href.trim();
            if (!ctx.hidden && (href === "#" || /^javascript:/i.test(href))) {
              warnings.push({
                category: "dead-control", line,
                target: href,
                message: `<${t.name}> uses href="${href.length > 40 ? href.slice(0, 40) + "…" : href}"` +
                  (a.role === "button" ? " (role=button: use a real <button>)" : ""),
              });
            } else {
              addRef("page", "href", href, t.pos, t.name);
            }
          }
          break;
        }
        case "link": {
          const rel = (a.rel || "").toLowerCase();
          if (!a.href || /preconnect|dns-prefetch/.test(rel)) break;
          if (/stylesheet|icon|preload|modulepreload|manifest|apple-touch/.test(rel)) {
            addRef("media", "href", a.href, t.pos, "link");
            if (/stylesheet/.test(rel)) stylesheets.push(a.href);
          } else {
            addRef("page", "href", a.href, t.pos, "link");
          }
          break;
        }
        case "script":
          if (a.src) addRef("media", "src", a.src, t.pos, "script");
          break;
        case "img": {
          if (a.src) addRef("media", "src", a.src, t.pos, "img");
          if (a.srcset) for (const s of parseSrcset(a.srcset)) addRef("media", "srcset", s.url, t.pos, "img");
          if (ctx.inBody && !ctx.hidden) {
            const style = (a.style || "").toLowerCase();
            const hasDims = a.width !== undefined && a.height !== undefined;
            const hasRatio = /aspect-ratio/.test(style);
            if (!hasDims && !hasRatio) {
              warnings.push({ category: "img-no-dimensions", line, target: a.src || "", message: "<img> has no width/height or aspect-ratio (layout shift risk)" });
            }
            contentImages++;
            const lazy = (a.loading || "").toLowerCase() === "lazy";
            const eager = (a.fetchpriority || "").toLowerCase() === "high" || (a.loading || "").toLowerCase() === "eager";
            if (contentImages > foldImages && !lazy && !eager) {
              warnings.push({ category: "img-not-lazy", line, target: a.src || "", message: `<img> #${contentImages} (below fold heuristic) lacks loading="lazy"` });
            }
          }
          break;
        }
        case "source":
          if (a.src) addRef("media", "src", a.src, t.pos, "source");
          if (a.srcset) for (const s of parseSrcset(a.srcset)) addRef("media", "srcset", s.url, t.pos, "source");
          break;
        case "video":
          if (a.poster) addRef("media", "poster", a.poster, t.pos, "video");
          if (a.src) addRef("media", "src", a.src, t.pos, "video");
          break;
        case "audio":
        case "embed":
          if (a.src) addRef("media", "src", a.src, t.pos, t.name);
          break;
        case "meta": {
          const prop = (a.property || a.name || "").toLowerCase();
          if (/^(og:image|og:video|twitter:image)(:url|:secure_url)?$/.test(prop) && a.content) {
            addRef("media", "content", a.content, t.pos, "meta");
          }
          break;
        }
        default:
          break;
      }
      if (a.style && /url\(/i.test(a.style)) {
        for (const u of extractCssUrls(a.style)) addRef("media", "style", u.url, t.pos, t.name);
      }
    },
    text(t, ctx) {
      if (inTitle && t.raw && t.rawIn === "title") {
        title = (title || "") + decodeEntities(t.text);
        inTitle = false;
        return;
      }
      if (t.raw && t.rawIn === "style") {
        for (const imp of findCssImports(t.text)) {
          warnings.push({ category: "css-import", line: lineAt(t.pos + imp.index), target: imp.url, message: "@import in inline <style> delays rendering" });
        }
        for (const u of extractCssUrls(t.text)) addRef("media", "style", u.url, t.pos + u.index, "style");
        return;
      }
      const isScript = t.raw && t.rawIn === "script";
      if (t.raw && !isScript) return;
      if (ctx.liveVerified) return;
      if (isScript) {
        const type = ((ctx.parent && ctx.parent.attrs.type) || "").toLowerCase();
        if (type && !/javascript|module/.test(type)) return; // JSON-LD etc.
      }
      const text = isScript ? t.text : decodeEntities(t.text);
      const re = new RegExp(LIVE_CLAIM_RE.source, "gi");
      let m;
      while ((m = re.exec(text))) {
        const snippet = text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30).replace(/\s+/g, " ").trim();
        warnings.push({
          category: "unverified-live",
          line: lineAt(t.pos + m.index),
          target: m[0],
          message: `${isScript ? "script string" : ctx.hidden ? "hidden text" : "text"} "${snippet}" is not marked data-live-verified`,
        });
      }
    },
  });

  return { refs, ids, warnings, stylesheets, title: title === null ? null : title.replace(/\s+/g, " ").trim() };
}

// ---------------------------------------------------------------- site walk
function listFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) out.push(relative(dir, full).split(sep).join("/"));
    }
  }
  return out.sort();
}

export function checkSite(siteDir, opts = {}) {
  const origins = opts.origins || DEFAULT_ORIGINS;
  const foldImages = opts.foldImages ?? DEFAULT_FOLD_IMAGES;
  const files = listFiles(siteDir);
  const fileSet = new Set(files);
  const exists = (rel) => fileSet.has(rel);
  const htmlFiles = files.filter((f) => f.endsWith(".html"));
  const issues = [];
  const pages = new Map(); // rel -> analysis
  const push = (severity, category, page, line, target, message) =>
    issues.push({ severity, category, page, line, target, message });

  for (const rel of htmlFiles) {
    const html = readFileSync(join(siteDir, rel), "utf8");
    pages.set(rel, analyzeHtml(html, { foldImages }));
  }

  const idsCache = new Map();
  const idsFor = (rel) => {
    if (pages.has(rel)) return pages.get(rel).ids;
    if (!idsCache.has(rel)) idsCache.set(rel, new Set());
    return idsCache.get(rel);
  };

  const checkRef = (pageRel, basePath, ref) => {
    const loc = toSitePath(ref.url, basePath, origins);
    if (!loc) return;
    const isMedia = ref.kind === "media";
    if (loc.template || loc.invalid) {
      push("error", isMedia ? "missing-media" : "broken-link", pageRel, ref.line, ref.url,
        `${ref.el} ${ref.attr} is ${loc.template ? "an unrendered template expression" : "not a valid URL"}`);
      return;
    }
    if (isDynamicPath(loc.path)) return;
    const target = resolveTarget(loc.path, exists);
    if (!target) {
      push("error", isMedia ? "missing-media" : "broken-link", pageRel, ref.line, ref.url,
        `${ref.el} ${ref.attr} -> ${loc.path} not found in build`);
      return;
    }
    if (!isMedia && loc.hash && !isIgnorableFragment(loc.hash) && target.endsWith(".html")) {
      if (!idsFor(target).has(loc.hash)) {
        push("error", "broken-fragment", pageRel, ref.line, ref.url,
          `#${loc.hash} has no matching id on ${pageUrlPath(target)}`);
      }
    }
  };

  const titles = new Map();
  const linkedCss = new Map(); // css rel -> first page
  for (const [rel, a] of pages) {
    const basePath = pageUrlPath(rel);
    for (const ref of a.refs) checkRef(rel, basePath, ref);
    for (const w of a.warnings) push("warning", w.category, rel, w.line, w.target, w.message);
    const isRedirect = /^Redirecting/i.test(a.title || "");
    if (a.title === null || a.title === "") {
      push("warning", "title-empty", rel, null, "", "missing or empty <title>");
    } else if (!isRedirect) {
      if (!titles.has(a.title)) titles.set(a.title, []);
      titles.get(a.title).push(rel);
    }
    for (const href of a.stylesheets) {
      const loc = toSitePath(href, basePath, origins);
      if (!loc || loc.template || loc.invalid) continue;
      const target = resolveTarget(loc.path, exists);
      if (target && target.endsWith(".css") && !linkedCss.has(target)) linkedCss.set(target, rel);
    }
  }
  for (const [title, rels] of titles) {
    if (rels.length < 2) continue;
    for (const rel of rels) {
      push("warning", "title-duplicate", rel, null, title,
        `<title> "${title.length > 70 ? title.slice(0, 70) + "…" : title}" shared by ${rels.length} pages`);
    }
  }

  // Linked stylesheets: render-blocking @import chains + url() targets.
  for (const [cssRel, firstPage] of linkedCss) {
    const css = readFileSync(join(siteDir, cssRel), "utf8");
    const lineAt = lineIndex(css);
    for (const imp of findCssImports(css)) {
      push("warning", "css-import", cssRel, lineAt(imp.index), imp.url,
        `@import in stylesheet linked from ${pageUrlPath(firstPage)} creates a render-blocking request chain`);
    }
    const cssBase = "/" + cssRel;
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
    for (const u of extractCssUrls(stripped)) {
      checkRef(cssRel, cssBase, { kind: "media", attr: "url()", url: u.url, line: lineAt(u.index), el: "css" });
    }
  }

  // Machine-readable route lists that feed navigation and search.
  if (fileSet.has("sitemap.xml")) {
    const xml = readFileSync(join(siteDir, "sitemap.xml"), "utf8");
    const lineAt = lineIndex(xml);
    const re = /<loc>\s*([^<\s]+)\s*<\/loc>/g;
    let m;
    while ((m = re.exec(xml))) {
      checkRef("sitemap.xml", "/", { kind: "page", attr: "loc", url: decodeEntities(m[1]), line: lineAt(m.index), el: "sitemap" });
    }
  }
  if (fileSet.has("search.json")) {
    try {
      const data = JSON.parse(readFileSync(join(siteDir, "search.json"), "utf8"));
      const list = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : [];
      list.forEach((item, idx) => {
        if (item && typeof item.url === "string") {
          checkRef("search.json", "/", { kind: "page", attr: "url", url: item.url, line: idx + 1, el: "search-entry" });
        }
        for (const key of ["image", "thumbnail", "poster"]) {
          if (item && typeof item[key] === "string" && item[key]) {
            checkRef("search.json", "/", { kind: "media", attr: key, url: item[key], line: idx + 1, el: "search-entry" });
          }
        }
      });
    } catch (e) {
      push("error", "broken-link", "search.json", null, "", `search.json is not valid JSON: ${e.message}`);
    }
  }

  // De-duplicate identical findings (same page/line/category/target).
  const seen = new Set();
  const unique = issues.filter((i) => {
    const k = [i.severity, i.category, i.page, i.line, i.target, i.message].join("\u0000");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { site: siteDir, pages: htmlFiles.length, files: files.length, issues: unique, summary: summarize(unique) };
}

export function summarize(issues) {
  const summary = { errors: 0, warnings: 0, byCategory: {} };
  for (const c of [...ERROR_CATEGORIES, ...WARNING_CATEGORIES]) summary.byCategory[c] = 0;
  for (const i of issues) {
    if (i.severity === "error") summary.errors++; else summary.warnings++;
    summary.byCategory[i.category] = (summary.byCategory[i.category] || 0) + 1;
  }
  return summary;
}

// ---------------------------------------------------------------- reporting
export function formatText(result, { max = 25 } = {}) {
  const lines = [];
  const { summary } = result;
  lines.push(`check-site: ${result.pages} HTML pages, ${result.files} files in ${result.site}`);
  lines.push(`errors: ${summary.errors}   warnings: ${summary.warnings}`);
  lines.push("");
  lines.push("category              severity  count  pages");
  for (const sev of ["error", "warning"]) {
    const cats = sev === "error" ? ERROR_CATEGORIES : WARNING_CATEGORIES;
    for (const c of cats) {
      const list = result.issues.filter((i) => i.category === c);
      const pageCount = new Set(list.map((i) => i.page)).size;
      lines.push(`${c.padEnd(22)}${sev.padEnd(10)}${String(list.length).padStart(5)}  ${String(pageCount).padStart(5)}`);
    }
  }
  for (const sev of ["error", "warning"]) {
    const cats = sev === "error" ? ERROR_CATEGORIES : WARNING_CATEGORIES;
    for (const c of cats) {
      const list = result.issues.filter((i) => i.category === c);
      if (!list.length) continue;
      lines.push("");
      lines.push(`== ${sev.toUpperCase()} ${c} (${list.length}) ==`);
      // Group by target so repeated template defects read as one line.
      const byTarget = new Map();
      for (const i of list) {
        const key = i.category === "title-duplicate" || i.category === "broken-link" || i.category === "missing-media" || i.category === "broken-fragment"
          ? i.target : `${i.page}`;
        if (!byTarget.has(key)) byTarget.set(key, []);
        byTarget.get(key).push(i);
      }
      const groups = [...byTarget.entries()].sort((x, y) => y[1].length - x[1].length);
      for (const [, group] of groups.slice(0, max)) {
        const first = group[0];
        const where = `${first.page}${first.line ? ":" + first.line : ""}`;
        const more = group.length > 1 ? `  (+${group.length - 1} more${new Set(group.map((g) => g.page)).size > 1 ? ` on ${new Set(group.map((g) => g.page)).size} pages` : ""})` : "";
        lines.push(`  ${where}  ${first.message}${more}`);
      }
      if (groups.length > max) lines.push(`  … ${groups.length - max} more groups (use --max or --json)`);
    }
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = { site: "_site", json: false, max: 25, origins: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--max") opts.max = Number(argv[++i]) || 25;
    else if (a === "--origin") (opts.origins ||= [...DEFAULT_ORIGINS]).push(argv[++i]);
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (!a.startsWith("--")) opts.site = a;
  }
  return opts;
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("usage: node scripts/check-site.mjs [siteDir=_site] [--json] [--max N] [--origin URL]");
    process.exit(0);
  }
  if (!existsSync(opts.site) || !statSync(opts.site).isDirectory()) {
    console.error(`check-site: ${opts.site} not found. Build first: bundle exec jekyll build`);
    process.exit(2);
  }
  const result = checkSite(opts.site, { origins: opts.origins || undefined });
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else console.log(formatText(result, { max: opts.max }));
  process.exit(result.summary.errors > 0 ? 1 : 0);
}

