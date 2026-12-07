// Regression: auto-generated hub pages (_plugins/programmatic_pages.rb) used
// to cross-link to sibling hubs that were never generated, e.g.
// /artists/by-country/italy/ -> /events/by-country/italy/ (no events there).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SITE = process.env.SITE_DIR || "_site";
const HUB_LINK = /href="(\/(?:artists|events)\/by-(?:country|technology)\/[a-z0-9-]+\/)"/g;

test("layout guards every sibling-hub cross-link on the target page existing", () => {
  const src = readFileSync("_layouts/programmatic-list.html", "utf8");
  const related = src.slice(src.indexOf("Cross-links to related"));
  const links = related.match(/<a href="\/(?:artists|events)\/by-[a-z]+\/\{\{ page\.slug \}\}\/"/g) || [];
  assert.equal(links.length, 3);
  const guarded = related.match(/\{% if _xpage %\}<a href="\/(?:artists|events)\/by-/g) || [];
  assert.equal(guarded.length, links.length, "an unguarded sibling-hub link is back");
});

test("built hub pages only link to hub pages that exist", (t) => {
  const roots = ["artists/by-country", "artists/by-technology", "events/by-country", "events/by-type", "technology"]
    .map((d) => join(SITE, d)).filter(existsSync);
  if (!roots.length) return t.skip(`${SITE} not built — run bundle exec jekyll build`);
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : f.endsWith(".html") && files.push(p); } };
  roots.forEach(walk);
  const broken = [];
  for (const f of files) {
    for (const [, href] of readFileSync(f, "utf8").matchAll(HUB_LINK)) {
      if (!existsSync(join(SITE, href, "index.html"))) broken.push(`${f} -> ${href}`);
    }
  }
  assert.deepEqual(broken, []);
});
