/*
 * vjs-geo.js — country normalisation + map tile health for the World Map.
 *
 * The countries page renders its list server-side with Liquid
 * (countries/index.html). The classify/tally functions here are the same rules
 * in plain JS so tests/countries.test.mjs can check the data and the built page
 * against them. The tile helpers are used at runtime by the map.
 *
 * Rules (keep in step with _data/geo_aliases.yml and the Liquid):
 *   raw   = record.country || record.location || ""
 *   head  = raw up to the first "("               ("France (venue TBA)" -> "France")
 *   parts = head split on " / "                   (multi-base)
 *   key   = text after the last comma of a part, lowercased, ".", ")", ";" removed
 *   key in non_country -> bucket; else aliases[key] || key must be a centroid key
 *   parts naming different places -> "multi"
 */
(function (root) {
  'use strict';

  // String#split with Ruby/Liquid semantics: trailing empty strings dropped.
  function rubySplit(str, sep) {
    if (str === '') return [];
    var out = String(str).split(sep);
    while (out.length && out[out.length - 1] === '') out.pop();
    return out;
  }

  function strip(s) { return String(s == null ? '' : s).trim(); }

  function partKey(part) {
    var bits = rubySplit(part, ',');
    var last = bits.length ? bits[bits.length - 1] : '';
    return strip(String(last).toLowerCase().replace(/[.);]/g, ''));
  }

  function headOf(raw) {
    var bits = rubySplit(strip(raw), '(');
    return strip(bits.length ? bits[0] : '');
  }

  // geo = { aliases, non_country, centroids }
  function resolvePart(part, geo) {
    var k = partKey(part);
    if (Object.prototype.hasOwnProperty.call(geo.non_country || {}, k)) {
      return '~' + geo.non_country[k];
    }
    var alias = (geo.aliases || {})[k];
    var ck = String(alias || k).toLowerCase();
    if (ck && Object.prototype.hasOwnProperty.call(geo.centroids || {}, ck)) return ck;
    return '~unknown';
  }

  function placeFor(location, bucketKey) {
    var loc = strip(location);
    if (bucketKey.charAt(0) === '~') return loc;
    var lh = headOf(loc);
    if (lh.indexOf(' / ') !== -1) return lh;
    var bits = rubySplit(lh, ',');
    var last = bits.length ? bits[bits.length - 1] : '';
    var n = lh.length - last.length - 1;
    return n > 0 ? strip(lh.slice(0, n)) : '';
  }

  /**
   * classify({country, location}, geo) ->
   *   { key, kind: 'country'|'online'|'international'|'multi'|'unknown', name, place }
   */
  function classify(record, geo) {
    record = record || {};
    var raw = strip(record.country || record.location || '');
    var parts = rubySplit(headOf(raw), ' / ');
    var seen = [];
    var hasCountry = false;
    var firstKnown = '';
    parts.forEach(function (p) {
      var r = resolvePart(p, geo);
      if (seen.indexOf(r) === -1) {
        seen.push(r);
        if (!firstKnown && r !== '~unknown') firstKnown = r;
      }
      if (r.charAt(0) !== '~') hasCountry = true;
    });
    var key;
    if (seen.length === 1) key = seen[0];
    else if (hasCountry) key = '~multi';
    else if (firstKnown) key = firstKnown;
    else key = '~unknown';

    var isCountry = key.charAt(0) !== '~';
    return {
      key: key,
      kind: isCountry ? 'country' : key.slice(1),
      name: isCountry ? geo.centroids[key].name : null,
      place: placeFor(record.location || '', key)
    };
  }

  /**
   * tally([{type, country, location}], geo) ->
   *   { countries: { Name: { total, byType: {type: n} } }, buckets: { kind: n }, total }
   */
  function tally(records, geo) {
    var out = { countries: {}, buckets: { online: 0, international: 0, multi: 0, unknown: 0 }, total: 0 };
    (records || []).forEach(function (rec) {
      var c = classify(rec, geo);
      out.total++;
      if (c.kind === 'country') {
        var e = out.countries[c.name] || (out.countries[c.name] = { total: 0, byType: {} });
        e.total++;
        e.byType[rec.type] = (e.byType[rec.type] || 0) + 1;
      } else {
        out.buckets[c.kind] = (out.buckets[c.kind] || 0) + 1;
      }
    });
    return out;
  }

  // --- Map tiles -----------------------------------------------------------

  var SECRET_PARAM = /[?&#](?:api[_-]?key|apikey|key|access[_-]?token|token|auth|signature|sig|client[_-]?secret)=/i;

  /** True if a tile URL template carries what looks like a credential. */
  function tileUrlHasSecret(url) {
    return SECRET_PARAM.test(String(url || ''));
  }

  /** A tile config is usable only with a URL, no secret and an attribution. */
  function validTileConfig(cfg) {
    return !!(cfg && typeof cfg.url === 'string' && /^https:\/\//.test(cfg.url) &&
      cfg.url.indexOf('{z}') !== -1 && !tileUrlHasSecret(cfg.url) &&
      strip(cfg.attribution) !== '');
  }

  /**
   * Tracks tile load/error events and decides whether the basemap loaded.
   * opts: { errorThreshold=3, timeoutMs=10000, onChange(state, info),
   *         setTimeout, clearTimeout }
   * States: 'idle' -> 'loading' -> 'ok' | 'failed'.
   * Fails when `errorThreshold` tiles error before any tile loads, or when no
   * tile has loaded within `timeoutMs`.
   */
  function createTileMonitor(opts) {
    opts = opts || {};
    var threshold = opts.errorThreshold || 3;
    var timeoutMs = opts.timeoutMs || 10000;
    var setT = opts.setTimeout || (typeof setTimeout !== 'undefined' ? setTimeout : null);
    var clearT = opts.clearTimeout || (typeof clearTimeout !== 'undefined' ? clearTimeout : null);
    var m = { state: 'idle', loaded: 0, errors: 0, reason: null };
    var timer = null;

    function set(state, reason) {
      if (m.state === state) return;
      m.state = state;
      m.reason = reason || null;
      if (state !== 'loading' && timer && clearT) { clearT(timer); timer = null; }
      if (opts.onChange) opts.onChange(state, { loaded: m.loaded, errors: m.errors, reason: m.reason });
    }

    m.start = function () {
      m.loaded = 0; m.errors = 0; m.state = 'idle';
      if (timer && clearT) clearT(timer);
      set('loading');
      if (setT) {
        timer = setT(function () {
          timer = null;
          if (m.state === 'loading' && m.loaded === 0) set('failed', 'timeout');
        }, timeoutMs);
      }
    };
    m.tileLoaded = function () {
      m.loaded++;
      if (m.state === 'loading') set('ok');
    };
    m.tileError = function () {
      m.errors++;
      if (m.state === 'loading' && m.loaded === 0 && m.errors >= threshold) set('failed', 'errors');
    };
    m.fail = function (reason) { set('failed', reason || 'error'); };
    return m;
  }

  var api = {
    classify: classify,
    tally: tally,
    partKey: partKey,
    tileUrlHasSecret: tileUrlHasSecret,
    validTileConfig: validTileConfig,
    createTileMonitor: createTileMonitor
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VJSGeo = api;
})(typeof window !== 'undefined' ? window : this);
