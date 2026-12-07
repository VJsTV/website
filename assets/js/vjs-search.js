/*
 * VJs TV site search — pure helpers shared by /search/ and the node tests.
 *
 * /search/ loads its records from /search.json and runs every query (from a
 * ?q= link or from typing) through search() below, so a /search/?q=X link
 * and typing X into the page always produce the same result set.
 *
 * URL contract (read on load, written back with history.replaceState):
 *   q      the query (the legacy `query` param from older links/forms is
 *          also read, then rewritten to `q`)
 *   type   artist | project | event | studio | technology  (aliases: `cat`,
 *          `category`; plural forms such as "artists" are accepted)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VJSSearch = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TYPES = ['artist', 'project', 'event', 'studio', 'technology'];
  var TYPE_LABELS = {
    artist: 'Artist',
    project: 'Project',
    event: 'Event',
    studio: 'Studio',
    technology: 'Technology'
  };
  var TYPE_LABELS_PLURAL = {
    artist: 'Artists',
    project: 'Projects',
    event: 'Events',
    studio: 'Studios',
    technology: 'Technology'
  };
  var SEARCH_FIELDS = ['title', 'desc', 'tags', 'location', 'artist', 'developer', 'event_type'];

  function fold(str) {
    var s = String(str == null ? '' : str).toLowerCase();
    if (typeof s.normalize === 'function') {
      s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
    }
    return s;
  }

  function normalizeType(value) {
    var t = fold(value).trim();
    if (!t || t === 'all') return 'all';
    if (TYPES.indexOf(t) !== -1) return t;
    if (t === 'technologies' || t === 'tech' || t === 'tools') return 'technology';
    if (t === 'vjs' || t === 'vj') return 'artist';
    if (t.charAt(t.length - 1) === 's' && TYPES.indexOf(t.slice(0, -1)) !== -1) return t.slice(0, -1);
    return 'all';
  }

  /** Parse a location.search string into { q, type }. */
  function parseState(search) {
    var params = new URLSearchParams(search || '');
    var q = params.get('q');
    if (q == null || q.trim() === '') q = params.get('query');
    var type = params.get('type') || params.get('cat') || params.get('category');
    return {
      q: (q || '').trim(),
      type: normalizeType(type)
    };
  }

  /** Build the canonical query string ("" when there is nothing to keep). */
  function buildQueryString(state) {
    var params = new URLSearchParams();
    if (state && state.q) params.set('q', state.q);
    if (state && state.type && state.type !== 'all') params.set('type', state.type);
    var s = params.toString();
    return s ? '?' + s : '';
  }

  function haystack(item) {
    var parts = [];
    for (var i = 0; i < SEARCH_FIELDS.length; i++) {
      var v = item[SEARCH_FIELDS[i]];
      if (v) parts.push(Array.isArray(v) ? v.join(' ') : v);
    }
    return fold(parts.join(' '));
  }

  /** Every whitespace-separated term must appear somewhere in the record. */
  function matches(item, query) {
    var terms = fold(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return false;
    var text = item.__hay || (item.__hay = haystack(item));
    for (var i = 0; i < terms.length; i++) {
      if (text.indexOf(terms[i]) === -1) return false;
    }
    return true;
  }

  function rank(item, query) {
    var title = fold(item.title);
    var q = fold(query).trim();
    if (title === q) return 0;
    if (title.indexOf(q) === 0) return 1;
    if (title.indexOf(q) !== -1) return 2;
    return 3;
  }

  /**
   * Run a search. Returns { all, results, counts } where `all` is every match
   * regardless of type, `results` is filtered to `type`, and `counts` holds
   * the number of matches per type (used to label the filter buttons).
   */
  function search(items, query, type) {
    var q = (query || '').trim();
    var t = normalizeType(type);
    var counts = { all: 0 };
    for (var k = 0; k < TYPES.length; k++) counts[TYPES[k]] = 0;
    if (!q) return { all: [], results: [], counts: counts };

    var all = [];
    for (var i = 0; i < items.length; i++) {
      if (matches(items[i], q)) all.push({ item: items[i], r: rank(items[i], q), i: i });
    }
    all.sort(function (a, b) { return a.r - b.r || a.i - b.i; });
    all = all.map(function (x) { return x.item; });
    all.forEach(function (it) {
      counts.all++;
      if (counts[it.type] != null) counts[it.type]++;
    });
    var results = t === 'all' ? all : all.filter(function (it) { return it.type === t; });
    return { all: all, results: results, counts: counts };
  }

  /** Human sentence for the live region / visible summary. */
  function describe(count, query, type) {
    var t = normalizeType(type);
    var noun = count === 1 ? 'result' : 'results';
    var scope = t === 'all' ? '' : ' in ' + TYPE_LABELS_PLURAL[t];
    if (!query) return '';
    if (count === 0) return 'No results for “' + query + '”' + scope + '.';
    return count + ' ' + noun + ' for “' + query + '”' + scope + '.';
  }

  function pageTitle(baseTitle, query) {
    return query ? '“' + query + '” — ' + baseTitle : baseTitle;
  }

  return {
    TYPES: TYPES,
    TYPE_LABELS: TYPE_LABELS,
    TYPE_LABELS_PLURAL: TYPE_LABELS_PLURAL,
    normalizeType: normalizeType,
    parseState: parseState,
    buildQueryString: buildQueryString,
    matches: matches,
    search: search,
    describe: describe,
    pageTitle: pageTitle
  };
}));
