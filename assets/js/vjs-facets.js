/*!
 * VJs TV — searchable facets for the Discover directories
 * (artists, projects, studios). No dependencies.
 *
 * The pure helpers (fold, canonicalise, matches, filterItems, countOptions,
 * filterOptions, parseQuery, buildQuery) are exported for node tests via
 * module.exports; in the browser the same object is window.VJSFacets and
 * VJSFacets.mount() wires up the markup rendered by
 * _includes/discover/facet.html.
 *
 * Facet values on items are canonical slugs produced at build time by
 * _includes/discover/canon.html from _data/facet_aliases.yml.
 * canonicalise() below mirrors that Liquid so tests can check the alias map
 * against real front matter.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) { module.exports = api; }
  else { root.VJSFacets = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------------------------------------------------------- pure */

  /** Lower-case, trim and strip diacritics: "Néstor" -> "nestor". */
  function fold(s) {
    s = String(s == null ? '' : s);
    if (s.normalize) s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
    return s.toLowerCase().replace(/\s+/g, ' ').trim();
  }

  /**
   * Mirror of _includes/discover/canon.html for one raw value.
   * aliases: parsed facet_aliases.yml ({drop:[], max_label_length:n, <group>:{key:label}})
   * Returns an array of canonical labels (possibly empty = dropped).
   */
  function canonicalise(raw, aliases, group, opts) {
    var map = (aliases && aliases[group]) || {};
    var v0 = String(raw == null ? '' : raw).trim();
    if (opts && opts.place) {
      // Location -> countries: each " / " segment, last ", " part unless the segment itself is aliased.
      var out = [];
      v0.split(' (')[0].split(' / ').forEach(function (seg) {
        seg = seg.trim();
        if (!Object.prototype.hasOwnProperty.call(map, seg.toLowerCase())) {
          var parts = seg.split(',');
          seg = parts[parts.length - 1].trim();
        }
        canonicalise(seg, aliases, group).forEach(function (l) { out.push(l); });
      });
      return out;
    }
    var drop = (aliases && aliases.drop) || [];
    var max = (aliases && aliases.max_label_length) || 40;
    var v = v0;
    if (!v) return [];
    var key = v.toLowerCase();
    if (drop.indexOf(key) !== -1) return [];
    var mapped = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    if (mapped == null) {
      var base = v.split(' (')[0].trim();
      var bkey = base.toLowerCase();
      if (!base || drop.indexOf(bkey) !== -1) return [];
      mapped = Object.prototype.hasOwnProperty.call(map, bkey) ? map[bkey] : null;
      if (mapped == null) mapped = base.length <= max ? base : null;
    }
    if (mapped == null || mapped === '-') return [];
    return mapped.split('|').map(function (s) { return s.trim(); }).filter(Boolean);
  }

  /** Canonical labels for a list of raw values, de-duplicated case-insensitively. */
  function canonicaliseAll(values, aliases, group, opts) {
    var out = [], seen = {};
    (values || []).forEach(function (raw) {
      canonicalise(raw, aliases, group, opts).forEach(function (label) {
        var k = label.toLowerCase();
        if (!seen[k]) { seen[k] = true; out.push(label); }
      });
    });
    return out;
  }

  /**
   * item: { facetKey: [slug, ...] }   selected: { facetKey: [slug, ...] }
   * OR within a facet, AND across facets. `except` skips one facet (for counts).
   */
  function matches(item, selected, except) {
    for (var f in selected) {
      if (!Object.prototype.hasOwnProperty.call(selected, f) || f === except) continue;
      var want = selected[f];
      if (!want || !want.length) continue;
      var have = item[f] || [];
      var ok = false;
      for (var i = 0; i < want.length; i++) { if (have.indexOf(want[i]) !== -1) { ok = true; break; } }
      if (!ok) return false;
    }
    return true;
  }

  /** Returns an array of booleans (visible?) parallel to items. */
  function filterItems(items, selected) {
    return items.map(function (it) { return matches(it, selected); });
  }

  /**
   * Count, for each option of `facet`, how many items would match if that
   * option were the facet's only constraint (other facets still apply).
   */
  function countOptions(items, selected, facet) {
    var counts = {};
    items.forEach(function (it) {
      if (!matches(it, selected, facet)) return;
      (it[facet] || []).forEach(function (v) { counts[v] = (counts[v] || 0) + 1; });
    });
    return counts;
  }

  /** options: [{value, label}] -> those whose folded label contains the folded query. */
  function filterOptions(options, query) {
    var q = fold(query);
    if (!q) return options.slice();
    return options.filter(function (o) { return fold(o.label).indexOf(q) !== -1; });
  }

  /** decodeURIComponent that never throws: a stray "%" yields null. */
  function safeDecode(s) {
    try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return null; }
  }

  /** "?style=a,b&sort=oldest" -> { selected: {style:[a,b]}, params: {sort:'oldest'} }. Malformed pairs are ignored. */
  function parseQuery(search, facetKeys) {
    var selected = {}, params = {};
    String(search || '').replace(/^\?/, '').split('&').forEach(function (pair) {
      if (!pair) return;
      var i = pair.indexOf('=');
      var k = safeDecode(i === -1 ? pair : pair.slice(0, i));
      var v = i === -1 ? '' : safeDecode(pair.slice(i + 1));
      if (k === null || v === null) return; // malformed (e.g. utm_campaign=50%off): ignore this pair
      if (facetKeys.indexOf(k) !== -1) {
        selected[k] = v.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      } else { params[k] = v; }
    });
    return { selected: selected, params: params };
  }

  /** Inverse of parseQuery. Stable key order: facets first, then params. Empty -> "". */
  function buildQuery(selected, params, facetKeys) {
    var parts = [];
    (facetKeys || Object.keys(selected || {})).forEach(function (k) {
      var vals = (selected && selected[k]) || [];
      if (vals.length) parts.push(encodeURIComponent(k) + '=' + vals.map(encodeURIComponent).join(','));
    });
    Object.keys(params || {}).forEach(function (k) {
      if (params[k] !== '' && params[k] != null) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /* ----------------------------------------------------------------- DOM */

  /**
   * mount({ root, items, noun:[singular, plural], countEl, emptyEl, params:[names],
   *         onParams(params) })
   * root contains [data-facet] blocks and an optional [data-facet-active] chip row.
   */
  function mount(cfg) {
    var doc = document;
    var root = cfg.root;
    var facetEls = Array.prototype.slice.call(root.querySelectorAll('[data-facet]'));
    var keys = facetEls.map(function (el) { return el.getAttribute('data-facet'); });
    var itemEls = Array.prototype.slice.call(cfg.items);
    var items = itemEls.map(function (el) {
      var o = {};
      keys.forEach(function (k) {
        var raw = el.getAttribute('data-f-' + k) || '';
        o[k] = raw.split(' ').filter(Boolean);
      });
      return o;
    });
    var extraNames = cfg.params || [];
    var params = {};
    var selected = {};
    keys.forEach(function (k) { selected[k] = []; });
    var activeRow = root.querySelector('[data-facet-active]');
    var chipList = activeRow && activeRow.querySelector('[data-facet-chips]');
    var clearBtn = root.querySelector('[data-facet-clear]');

    var facets = facetEls.map(function (el) {
      var key = el.getAttribute('data-facet');
      var toggle = el.querySelector('[data-facet-toggle]');
      var panel = el.querySelector('[data-facet-panel]');
      var search = el.querySelector('[data-facet-search]');
      var hint = el.querySelector('[data-facet-hint]');
      var none = el.querySelector('[data-facet-none]');
      var badge = el.querySelector('[data-facet-badge]');
      var opts = Array.prototype.slice.call(el.querySelectorAll('[data-facet-option]')).map(function (row) {
        var input = row.querySelector('input');
        return { row: row, input: input, value: input.value, label: row.getAttribute('data-label'),
                 countEl: row.querySelector('[data-facet-count]') };
      });
      var f = { key: key, el: el, toggle: toggle, panel: panel, search: search, hint: hint,
                none: none, badge: badge, opts: opts, label: el.getAttribute('data-facet-label') || key };
      opts.forEach(function (o) {
        o.input.addEventListener('change', function () {
          var list = selected[key];
          var i = list.indexOf(o.value);
          if (o.input.checked && i === -1) list.push(o.value);
          if (!o.input.checked && i !== -1) list.splice(i, 1);
          update(true);
        });
      });
      if (search) search.addEventListener('input', function () { applySearch(f); });
      if (toggle) toggle.addEventListener('click', function () { setOpen(f, toggle.getAttribute('aria-expanded') !== 'true'); });
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && toggle && toggle.getAttribute('aria-expanded') === 'true') {
          e.stopPropagation();
          setOpen(f, false);
          toggle.focus();
        }
      });
      return f;
    });

    function setOpen(f, open) {
      if (!f.toggle || !f.panel) return;
      if (open) facets.forEach(function (o) { if (o !== f) setOpen(o, false); });
      f.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      f.panel.hidden = !open;
      f.el.classList.toggle('is-open', open);
      if (open && f.search) f.search.focus();
    }

    doc.addEventListener('click', function (e) {
      facets.forEach(function (f) {
        if (f.toggle && f.toggle.getAttribute('aria-expanded') === 'true' && !f.el.contains(e.target)) setOpen(f, false);
      });
    });

    function applySearch(f) {
      var shown = filterOptions(f.opts, f.search ? f.search.value : '');
      f.opts.forEach(function (o) { o.row.hidden = shown.indexOf(o) === -1; });
      if (f.none) f.none.hidden = shown.length !== 0;
      if (f.hint) f.hint.textContent = shown.length + ' of ' + f.opts.length + ' options';
    }

    function labelFor(f, value) {
      for (var i = 0; i < f.opts.length; i++) if (f.opts[i].value === value) return f.opts[i].label;
      return value;
    }

    function renderChips() {
      if (!chipList) return;
      chipList.innerHTML = '';
      var any = false;
      facets.forEach(function (f) {
        selected[f.key].forEach(function (v) {
          any = true;
          var li = doc.createElement('li');
          var b = doc.createElement('button');
          b.type = 'button';
          b.className = 'dc-chip';
          var label = labelFor(f, v);
          // Accessible name = "Remove filter " + the visible text (WCAG 2.5.3 Label in Name).
          b.innerHTML = '<span class="dc-sr-only">Remove filter </span><span class="dc-chip-facet"></span><span class="dc-chip-label"></span><span class="dc-chip-x" aria-hidden="true">&times;</span>';
          b.querySelector('.dc-chip-facet').textContent = f.label + ': ';
          b.querySelector('.dc-chip-label').textContent = label;
          b.addEventListener('click', function () {
            var list = selected[f.key];
            var i = list.indexOf(v);
            if (i !== -1) list.splice(i, 1);
            update(true);
            // Next chip if any; once the chip row hides, the facet's toggle (always visible).
            var next = chipList.querySelector('button') || f.toggle;
            if (next) next.focus();
          });
          li.appendChild(b);
          chipList.appendChild(li);
        });
      });
      if (activeRow) activeRow.hidden = !any;
    }

    function update(pushUrl) {
      var vis = filterItems(items, selected);
      var n = 0;
      itemEls.forEach(function (el, i) { el.hidden = !vis[i]; el.style.display = vis[i] ? '' : 'none'; if (vis[i]) n++; });
      facets.forEach(function (f) {
        var counts = countOptions(items, selected, f.key);
        f.opts.forEach(function (o) {
          var c = counts[o.value] || 0;
          o.input.checked = selected[f.key].indexOf(o.value) !== -1;
          if (o.countEl) o.countEl.textContent = String(c);
          o.row.classList.toggle('is-zero', c === 0 && !o.input.checked);
        });
        var k = selected[f.key].length;
        if (f.badge) { f.badge.textContent = String(k); f.badge.hidden = k === 0; }
        if (f.toggle) f.toggle.classList.toggle('is-active', k > 0);
      });
      renderChips();
      if (cfg.countEl) {
        var noun = cfg.noun || ['result', 'results'];
        var total = items.length;
        cfg.countEl.innerHTML = '<strong>' + n + '</strong> ' + (n === 1 ? noun[0] : noun[1]) +
          (n !== total ? ' <span class="dc-count-of">of ' + total + '</span>' : '');
      }
      if (cfg.emptyEl) {
        cfg.emptyEl.hidden = n !== 0;
        cfg.emptyEl.style.display = n === 0 ? 'block' : 'none';
      }
      if (pushUrl) writeUrl();
      if (typeof cfg.onUpdate === 'function') cfg.onUpdate(n);
    }

    function writeUrl() {
      if (!window.history || !history.replaceState) return;
      var qs = buildQuery(selected, params, keys);
      history.replaceState(history.state, '', location.pathname + qs + location.hash);
    }

    function readUrl() {
      var parsed = parseQuery(location.search, keys);
      keys.forEach(function (k) {
        var valid = facets.filter(function (f) { return f.key === k; })[0].opts.map(function (o) { return o.value; });
        selected[k] = (parsed.selected[k] || []).filter(function (v) { return valid.indexOf(v) !== -1; });
      });
      params = {};
      extraNames.forEach(function (p) { if (parsed.params[p]) params[p] = parsed.params[p]; });
      if (typeof cfg.onParams === 'function') cfg.onParams(params);
    }

    function clearAll() {
      keys.forEach(function (k) { selected[k] = []; });
      facets.forEach(function (f) { if (f.search) { f.search.value = ''; applySearch(f); } });
      update(true);
    }

    if (clearBtn) clearBtn.addEventListener('click', function () {
      clearAll();
      var t = facets[0] && facets[0].toggle;
      if (t) t.focus();
    });
    window.addEventListener('popstate', function () { readUrl(); update(false); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) { readUrl(); update(false); } });

    facets.forEach(applySearch);
    readUrl();
    update(false);

    return {
      clearAll: clearAll,
      selected: selected,
      setParam: function (name, value) {
        if (value === '' || value == null) delete params[name]; else params[name] = value;
        writeUrl();
      },
      select: function (key, value) {
        if (selected[key] && selected[key].indexOf(value) === -1) { selected[key].push(value); update(true); }
      }
    };
  }

  /**
   * Wire a whole Discover index page rendered with _includes/discover/toolbar.html:
   *   #<id>-filters, #<id>-grid (children = items), #<id>-count, #<id>-empty
   * Adds grid/list ([data-view]), optional Latest/Oldest ([data-sort], items
   * carry data-year) and reset buttons ([data-facet-reset]). View and sort are
   * kept in the URL next to the filters.
   */
  function directory(id, noun) {
    var doc = document;
    var root = doc.getElementById(id + '-filters');
    var grid = doc.getElementById(id + '-grid');
    if (!root || !grid) return null;
    var viewBtns = Array.prototype.slice.call(root.querySelectorAll('[data-view]'));
    var sortBtns = Array.prototype.slice.call(root.querySelectorAll('[data-sort]'));
    var api;

    function setView(mode, fromUrl) {
      var list = mode === 'list';
      grid.classList.toggle('is-list', list);
      viewBtns.forEach(function (b) {
        var on = b.getAttribute('data-view') === (list ? 'list' : 'grid');
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      if (!fromUrl && api) api.setParam('view', list ? 'list' : '');
    }
    function setSort(order, fromUrl) {
      if (!sortBtns.length) return;
      var oldest = order === 'oldest';
      sortBtns.forEach(function (b) {
        var on = b.getAttribute('data-sort') === (oldest ? 'oldest' : 'latest');
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      var items = Array.prototype.slice.call(grid.children);
      items.sort(function (a, b) {
        var ya = parseInt(a.getAttribute('data-year') || 0, 10), yb = parseInt(b.getAttribute('data-year') || 0, 10);
        return oldest ? ya - yb : yb - ya;
      });
      items.forEach(function (el) { grid.appendChild(el); });
      if (!fromUrl && api) api.setParam('sort', oldest ? 'oldest' : '');
    }
    viewBtns.forEach(function (b) { b.addEventListener('click', function () { setView(b.getAttribute('data-view')); }); });
    sortBtns.forEach(function (b) { b.addEventListener('click', function () { setSort(b.getAttribute('data-sort')); }); });

    api = mount({
      root: root,
      items: grid.children,
      noun: noun,
      countEl: doc.getElementById(id + '-count'),
      emptyEl: doc.getElementById(id + '-empty'),
      params: ['view', 'sort'],
      onParams: function (p) { setView(p.view, true); setSort(p.sort, true); }
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-facet-reset="' + id + '"]'), function (b) {
      b.addEventListener('click', function () {
        api.clearAll();
        var t = root.querySelector('[data-facet-toggle]');
        if (t) t.focus();
      });
    });
    return api;
  }

  return {
    directory: directory,
    fold: fold,
    canonicalise: canonicalise,
    canonicaliseAll: canonicaliseAll,
    matches: matches,
    filterItems: filterItems,
    countOptions: countOptions,
    filterOptions: filterOptions,
    parseQuery: parseQuery,
    buildQuery: buildQuery,
    mount: mount
  };
});
