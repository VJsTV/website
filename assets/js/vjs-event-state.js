/*
 * VJs TV — shared event-state model.
 *
 * One place that decides what an event "is" right now. Used by the home
 * on-air strip + schedule popover, the events list, the event detail page
 * and the Live page, and by tests/event-state.test.mjs under node.
 *
 * Inputs (all from front matter, as emitted by _includes/event-data.html):
 *   date        "YYYY-MM-DD"  first day (required)
 *   end_date    "YYYY-MM-DD"  last day, inclusive (optional, defaults to date)
 *   timezone    IANA zone     the event's local zone (optional, default UTC)
 *   time        free text     e.g. "21:00 CET" (display only)
 *   event_type  e.g. "Festival", "Live Stream"
 *   stream_status  "live" only when a stream is verified live (none today)
 *   replay_url  URL of a published replay (optional)
 *   continuous  true for 24/7 playlist channels
 *
 * States:
 *   live       explicit stream_status: live, and today is within the dates
 *   running    today (in the event's zone) is within date..end_date
 *   scheduled  first day is in the future
 *   ended      last day is in the past
 *   playlist   continuous channel (loop), never "live"
 */
(function (root) {
  'use strict';

  var DAY_MS = 86400000;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
    'September', 'October', 'November', 'December'];

  function validZone(tz) {
    if (!tz) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
  }

  function zoneOf(ev) {
    return ev && validZone(ev.timezone) ? ev.timezone : 'UTC';
  }

  /* "YYYY-MM-DD" of the instant `now` as seen in zone `tz`. */
  function dateInZone(now, tz) {
    var d = now instanceof Date ? now : new Date(now);
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: validZone(tz) ? tz : 'UTC', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(d);
    var o = {};
    parts.forEach(function (p) { o[p.type] = p.value; });
    return o.year + '-' + o.month + '-' + o.day;
  }

  function normDate(v) {
    if (!v) return null;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    var m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? m[1] + '-' + m[2] + '-' + m[3] : null;
  }

  /* Whole days between two YYYY-MM-DD strings (b - a). */
  function dayDiff(a, b) {
    return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
  }

  function isStream(ev) {
    return !!ev && /live\s*stream/i.test(ev.event_type || '');
  }

  /* A website that only points back at our own /live page is not an event website. */
  function isSelfLiveLink(url) {
    if (!url) return false;
    return /^(https?:\/\/(www\.)?vjstv\.com)?\/live\/?(#.*)?$/i.test(String(url).trim());
  }

  function replayInfo(ev) {
    if (ev && ev.replay_url) return { available: true, label: 'Replay available', url: ev.replay_url };
    return { available: false, label: 'No replay published', url: null };
  }

  function classify(ev, now) {
    now = now || new Date();
    var replay = replayInfo(ev);
    if (ev && (ev.continuous === true || ev.type === 'playlist')) {
      return { state: 'playlist', label: 'Playlist on loop', short: 'Playlist', replay: replay };
    }
    var start = normDate(ev && ev.date);
    if (!start) return { state: 'unknown', label: 'Date to be confirmed', short: 'TBC', replay: replay };
    var end = normDate(ev.end_date) || start;
    if (end < start) end = start;
    var tz = zoneOf(ev);
    var today = dateInZone(now, tz);
    var dayCount = dayDiff(start, end) + 1;
    var res = { start: start, end: end, timezone: tz, today: today, dayCount: dayCount, replay: replay };

    if (today < start) {
      var inDays = dayDiff(today, start);
      res.state = 'scheduled';
      res.daysUntil = inDays;
      res.short = 'Upcoming';
      res.label = inDays === 1 ? 'Starts tomorrow' : 'Upcoming';
      return res;
    }
    if (today > end) {
      res.state = 'ended';
      res.short = 'Ended';
      res.label = 'Ended';
      return res;
    }
    res.dayIndex = dayDiff(start, today) + 1;
    if (String(ev.stream_status || '').toLowerCase() === 'live') {
      res.state = 'live';
      res.short = 'Live now';
      res.label = 'Live now';
      return res;
    }
    res.state = 'running';
    res.short = 'Running now';
    res.label = dayCount > 1 ? 'Running now · day ' + res.dayIndex + ' of ' + dayCount : 'Running today';
    return res;
  }

  function parseYMD(s) {
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
  }

  /* "Dec 5–8, 2026", "Dec 30, 2026 – Jan 6, 2027", "Dec 10, 2026" */
  function formatRange(ev, long) {
    var names = long ? MONTHS_LONG : MONTHS;
    var a = parseYMD(normDate(ev.date) || '');
    if (!a) return '';
    var b = parseYMD(normDate(ev.end_date) || '') || a;
    if (a.y === b.y && a.m === b.m && a.d === b.d) return names[a.m - 1] + ' ' + a.d + ', ' + a.y;
    if (a.y === b.y && a.m === b.m) return names[a.m - 1] + ' ' + a.d + '–' + b.d + ', ' + a.y;
    if (a.y === b.y) return names[a.m - 1] + ' ' + a.d + ' – ' + names[b.m - 1] + ' ' + b.d + ', ' + a.y;
    return names[a.m - 1] + ' ' + a.d + ', ' + a.y + ' – ' + names[b.m - 1] + ' ' + b.d + ', ' + b.y;
  }

  /* Offset (ms) of zone tz at instant d: wall-clock(tz) - UTC. */
  function zoneOffset(d, tz) {
    var p = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
    var asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    return asUtc - Math.floor(d.getTime() / 1000) * 1000;
  }

  /*
   * Exact start instant, or null. Only returned when the event documents a
   * date, a clock time AND an explicit timezone — the only case where a
   * countdown is honest.
   */
  function startInstant(ev) {
    if (!ev || !validZone(ev.timezone)) return null;
    var day = parseYMD(normDate(ev.date) || '');
    var t = String(ev.start_time || ev.time || '').match(/^\s*(?:doors\s+)?(\d{1,2}):(\d{2})/i);
    if (!day || !t) return null;
    var guess = Date.UTC(day.y, day.m - 1, day.d, +t[1], +t[2]);
    var off = zoneOffset(new Date(guess), ev.timezone);
    var inst = guess - off;
    var off2 = zoneOffset(new Date(inst), ev.timezone);
    if (off2 !== off) inst = guess - off2;
    return new Date(inst);
  }

  function group(events, now) {
    var out = { live: [], running: [], scheduled: [], ended: [], playlist: [], unknown: [] };
    (events || []).forEach(function (ev) {
      var s = classify(ev, now);
      (out[s.state] || out.unknown).push({ event: ev, status: s });
    });
    var asc = function (a, b) { return a.status.start < b.status.start ? -1 : a.status.start > b.status.start ? 1 : 0; };
    out.running.sort(asc);
    out.live.sort(asc);
    out.scheduled.sort(asc);
    out.ended.sort(function (a, b) { return -asc(a, b); });
    return out;
  }

  /*
   * Next VJs TV broadcast: the soonest *scheduled* Live Stream event.
   * Never returns something that has already started or ended.
   * countdown is true only when startInstant() is known and in the future.
   */
  function nextBroadcast(events, now) {
    now = now || new Date();
    var g = group((events || []).filter(isStream), now);
    if (!g.scheduled.length) return null;
    var first = g.scheduled[0];
    var inst = startInstant(first.event);
    return {
      event: first.event,
      status: first.status,
      start: inst,
      countdown: !!(inst && inst.getTime() > now.getTime())
    };
  }

  var api = {
    classify: classify,
    group: group,
    nextBroadcast: nextBroadcast,
    startInstant: startInstant,
    formatRange: formatRange,
    dateInZone: dateInZone,
    isStream: isStream,
    isSelfLiveLink: isSelfLiveLink,
    replayInfo: replayInfo
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VJSEventState = api;
})(typeof window !== 'undefined' ? window : this);
