# Site quality checks

Three tools check the **built** site (`_site/`). They do not use the network
and need no new dependencies.

| Tool | Runs in `npm test` | Needs |
| --- | --- | --- |
| `scripts/check-site.mjs` | via the test below | Node 22 |
| `tests/site-integrity.test.mjs` | yes (`node --test 'tests/**/*.test.mjs'`) | Node 22; a fresh build for the whole-site part |
| `scripts/check-responsive.mjs` | no | Node 22 + Playwright with Chromium (`require('playwright')`) |

```sh
bundle exec jekyll build                      # writes _site/
node scripts/check-site.mjs                   # text report; exit 1 on hard errors
node scripts/check-site.mjs _site --json      # machine output
node --test 'tests/**/*.test.mjs'             # unit tests + whole-site integrity
node scripts/check-responsive.mjs --out responsive.json --shots shots/
```

Build somewhere else and point the tools at it to keep `_site/` (which git
tracks) unchanged:
`bundle exec jekyll build -d /tmp/site && SITE_DIR=/tmp/site node --test 'tests/**/*.test.mjs'`.

## check-site.mjs

The script walks every HTML file in the build. External URLs are ignored.
Paths under `/api/` and `/cdn-cgi/` belong to the Worker, so the script does
not look for them on disk. Internal URLs resolve the way Jekyll and Cloudflare
serve pretty URLs: `/x`, `/x/`, `/x.html` and `/x/index.html` all count.

**Errors** (exit code 1):

- **`broken-link`:** an internal `<a>`/`<area>` href, a non-asset `<link>`, a
  `sitemap.xml` `<loc>` or a `search.json` `url` points to a route that is not
  in the build.
- **`broken-fragment`:** a same-site `#fragment` (for example
  `/terms#submissions`) has no matching `id` or `a[name]` on the target page.
  The script skips `#`, `#top`, `#!/…`, `#/…` and fragments that contain
  `=`/`&`.
- **`missing-media`:** one of these points to a file that is not in the build:
  - `img src`/`srcset`, `source src`/`srcset`, `video poster`/`src`, `script src`
  - a stylesheet, icon or preload `<link>`
  - `og:image` or `twitter:image`
  - a CSS `url()` in a `style=""` attribute, an inline `<style>`, or a linked
    stylesheet

**Warnings** (reported, exit code unchanged):

- **`dead-control`:** a visible `<a href="#">` or `javascript:` link. Use a real
  `<button>` or a real URL.
- **`img-no-dimensions`:** an `<img>` without both `width` and `height` and
  without an inline `aspect-ratio`. This is a CLS risk.
- **`img-not-lazy`:** an `<img>` after the first two content images without
  `loading="lazy"`. `fetchpriority="high"` or `loading="eager"` marks an image
  as intentionally eager.
- **`css-import`:** an `@import` in a stylesheet linked from a page, or in an
  inline `<style>`. Each one adds a render-blocking request chain.
- **`title-empty`** and **`title-duplicate`:** a page has no `<title>`, or
  several pages share the same one.
- **`unverified-live`:** the text `LIVE NOW` or `ON AIR`, or that text in a
  script string, without the live flag described below.

### Marking a verified live indicator

A "LIVE NOW" or "ON AIR" label may appear only when the live state comes from
real data, such as a confirmed stream or a schedule slot in progress. Put
`data-live-verified` on the label or on an ancestor:

```html
<span class="vjs-live-badge" data-live-verified>Live now</span>
<script data-live-verified>/* renders "ON AIR" only from the live schedule */</script>
```

`data-live-verified="false"` does not count as the flag. Any other occurrence
is reported, including the text inside hidden templates and JS strings, which
JavaScript can reveal later.

## tests/site-integrity.test.mjs

- **Unit tests:** small HTML strings and temporary directories exercise URL
  resolution, pretty URLs, fragments, `srcset` parsing (the HTML spec comma
  rules), CSS `url()` and `@import`, dead controls, the image heuristics, the
  live flag and the title checks.
- **Whole-site test:** this test runs on `$SITE_DIR` or `./_site`.
  - The test is **skipped** when the build is missing, or when more than 5% of
    collection documents have no page. That 5% case means a stale snapshot,
    such as the tracked `_site/` from August 2026.
  - The test **fails** when any collection document in `_vjs`, `_projects`,
    `_studios`, `_technology`, `_events`, `_loop_packs` or `_sponsors` has no
    output page.
  - The test also **fails** on any error-category finding, or any
    `unverified-live`, `dead-control`, `title-empty` or `css-import` finding,
    that `BASELINE_ALLOWLIST` does not cover.
  - Image warnings and duplicate titles are printed as diagnostics only.
- **`BASELINE_ALLOWLIST`:** this list records the known failures on `main`
  as of 7 Dec 2026. Each entry names the branch that is expected to fix it.
  When the fix lands, the test prints `allowlist entry no longer needed`;
  delete that entry then. Never add an entry without an owner.

## check-responsive.mjs

The script serves the build with a small Node static server. It mirrors the
pretty-URL rules and falls back to `404.html`. It opens these routes at 320,
390, 768, 1024, 1440 and 1920 px (900 px tall):

- `/`, `/live/`, `/events/`, `/artists/`, `/projects/`, `/studios/`, `/technology/`
- the first detail page of each type
- `/search/?query=TouchDesigner`, `/marketplace/`, `/submit/`, `/partners/`,
  `/sponsors/`, `/countries/`, `/free-loops/`, `/terms/`

It reports these checks:

- **Overflow:** `scrollWidth > innerWidth`. The report lists the outermost
  elements whose right edge passes the viewport, skipping elements inside
  clipping or fixed ancestors.
  - `*` means the page really scrolls sideways.
  - Without `*`, `overflow-x: hidden` clips the extra width. That content
    cannot be reached, and focus can still scroll to it.
- **Focus:** the script presses Tab 10 times from the top of the page and
  checks each focused element. It records a problem when the element:
  - has no outline and no box-shadow
  - has a zero-size box
  - is outside the viewport
  - is covered by another element, such as the sticky header or the mobile
    bottom bar (checked with `elementFromPoint`)
- **Reduced motion:** at 390 and 1440 px with `reducedMotion: 'reduce'`, the
  script looks for these, measured 1.5 s after the `load` event:
  - CSS animations still running (endless, or more than 1 s left)
  - autoplaying `<video>`s
  - continuous `requestAnimationFrame` loops (30 or more callbacks per second)
- **CLS:** the sum of `layout-shift` entries without recent input during load,
  plus 1.5 s to settle. Anything above 0.1 counts as poor.

The script blocks external requests by default, so the run is deterministic.
As a result, web fonts and video embeds do not load. `--allow-external` turns
them back on. Other options:

| Option | Effect |
| --- | --- |
| `--routes` | the routes to check |
| `--widths` | the viewport widths to test |
| `--tabs` | how many Tab presses per page |
| `--json` | JSON output on stdout |
| `--out file.json` | writes the JSON to a file |
| `--shots dir/` | screenshots of the worst overflow, offenders outlined in magenta |
| `--max-shots N` | the number of screenshots |
| `--concurrency N` | how many pages load in parallel |
| `--strict` | exit code 1 on any overflow, focus or motion issue |

A full run takes about 3 minutes.

## Known gaps

- `_config.yml` does not exclude `scripts/`, `tests/`, `worker/`, `docs/`,
  `package.json` or `package-lock.json`. Jekyll therefore copies them into
  `_site/`, and the Worker serves them as static files, for example
  `/worker/index.js`. They are not secret, but they should not be served.
- The tracked `_site/` is a stale snapshot from August 2026, with 186 of
  today's 407 pages. Treat it as unreliable for any check.
