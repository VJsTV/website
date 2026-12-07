/*
 * VJs TV — shared event-state model.
 *
 * One place that decides what an event "is" right now. Used by the home
 * on-air strip + schedule popover, the events list, the programmatic event
 * lists, the event detail page and the Live page, and by
 * tests/event-state.test.mjs under node.
 *
 * Inputs (all from front matter, as emitted by _includes/event-data.html):
 *   date        "YYYY-MM-DD"  first day (required)
 *   end_date    "YYYY-MM-DD"  last day, inclusive (optional, defaults to date)
 *   timezone    IANA zone     the event's local zone (optional, default UTC)
 *   start_time  "HH:MM"       optional; with end_time, the event is ONE
 *   end_time    "HH:MM"       continuous session from date@start_time to
 *                             end_date@end_time in the event's timezone
 *                             (e.g. an all-night party 22:00–06:00)
 *   sessions    [{date, end_date}]  optional separate date ranges (e.g. two
 *                             festival weekends); gaps between them are not
 *                             "running"
 *   time        free text     e.g. "21:00 CET" (display only)
 *   event_type  e.g. "Festival", "Live Stream"
 *   stream_status  "live" only when a stream is verified live (none today)
 *   replay_url  URL of a published replay (optional)
 *   continuous  true for 24/7 playlist channels
 *
 * States:
 *   live       explicit stream_status: live, and the event is running
 *   running    now is within the event (whole local days, a timed session,
 *              or one of its sessions)
 *   scheduled  not started yet (or between two sessions)
 *   ended      over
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

  function normTime(v) {
    var m = String(v || '').match(/^\s*(\d{1,2}):(\d{2})\s*$/);
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    return (m[1].length === 1 ? '0' : '') + m[1] + ':' + m[2];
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

  function parseYMD(s) {
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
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

  /* The instant of local wall-clock `ymd hh:mm` in zone tz. */
  function zonedInstant(ymd, hhmm, tz) {
    var day = parseYMD(ymd || '');
    var t = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
    if (!day || !t) return null;
    var guess = Date.UTC(day.y, day.m - 1, day.d, +t[1], +t[2]);
    var off = zoneOffset(new Date(guess), tz);
    var inst = guess - off;
    var off2 = zoneOffset(new Date(inst), tz);
    if (off2 !== off) inst = guess - off2;
    return new Date(inst);
  }

  function sessionsOf(ev) {
    if (!ev || !ev.sessions) return null;
    var list = ev.sessions;
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch (e) { return null; } }
    if (!Array.isArray(list) || !list.length) return null;
    var out = list.map(function (s) {
      var a = normDate(s && s.date);
      var b = normDate(s && s.end_date) || a;
      return a ? { start: a, end: b < a ? a : b } : null;
    }).filter(Boolean);
    out.sort(function (x, y) { return x.start < y.start ? -1 : x.start > y.start ? 1 : 0; });
    return out.length ? out : null;
  }

  function fmtShortDay(ymd) {
    var p = parseYMD(ymd);
    return p ? MONTHS[p.m - 1] + ' ' + p.d : '';
  }

  function classify(ev, now) {
    now = now || new Date();
    var replay = replayInfo(ev);
    if (ev && (ev.continuous === true || ev.type === 'playlist')) {
      return { state: 'playlist', label: 'Playlist on loop', short: 'Playlist', replay: replay };
    }
    var sessions = sessionsOf(ev);
    var start = normDate(ev && ev.date);
    if (!start && sessions) start = sessions[0].start;
    if (!start) return { state: 'unknown', label: 'Date to be confirmed', short: 'TBC', replay: replay };
    var end = normDate(ev.end_date) || start;
    if (sessions) { start = sessions[0].start; end = sessions[sessions.length - 1].end; }
    if (end < start) end = start;
    var tz = zoneOf(ev);
    var today = dateInZone(now, tz);
    var res = { start: start, end: end, timezone: tz, today: today, replay: replay };
    var verifiedLive = String(ev.stream_status || '').toLowerCase() === 'live';

    function scheduled(firstDay, extraLabel) {
      var inDays = dayDiff(today, firstDay);
      res.state = 'scheduled';
      res.daysUntil = inDays;
      res.short = 'Upcoming';
      res.label = extraLabel || (inDays === 0 ? 'Starts today' : inDays === 1 ? 'Starts tomorrow' : 'Upcoming');
      return res;
    }
    function ended() { res.state = 'ended'; res.short = 'Ended'; res.label = 'Ended'; return res; }
    function running(label) {
      if (verifiedLive) { res.state = 'live'; res.short = 'Live now'; res.label = 'Live now'; return res; }
      res.state = 'running'; res.short = 'Running now'; res.label = label; return res;
    }

    /* One continuous timed session (e.g. 22:00 Dec 31 → 06:00 Jan 1). */
    var st = normTime(ev.start_time), et = normTime(ev.end_time);
    if (st && et && !sessions) {
      var endDay = normDate(ev.end_date) || (et <= st ? null : start);
      if (!endDay) { var sd = parseYMD(start); endDay = new Date(Date.UTC(sd.y, sd.m - 1, sd.d + 1)).toISOString().slice(0, 10); }
      var a = zonedInstant(start, st, tz), b = zonedInstant(endDay, et, tz);
      res.timed = true;
      res.startsAt = a; res.endsAt = b;
      res.dayIndex = 1; res.dayCount = 1;
      res.end = endDay;
      if (now < a) return scheduled(start, today === start ? 'Starts today at ' + st : null);
      if (now > b) return ended();
      return running('Running now');
    }

    /* Separate date ranges: running only inside one of them. */
    if (sessions) {
      res.sessionCount = sessions.length;
      if (today < start) return scheduled(start);
      if (today > end) return ended();
      for (var i = 0; i < sessions.length; i++) {
        var s = sessions[i];
        if (today >= s.start && today <= s.end) {
          res.session = i + 1;
          res.dayIndex = dayDiff(s.start, today) + 1;
          res.dayCount = dayDiff(s.start, s.end) + 1;
          return running('Running now · part ' + (i + 1) + ' of ' + sessions.length +
            (res.dayCount > 1 ? ', day ' + res.dayIndex + ' of ' + res.dayCount : ''));
        }
        if (today < s.start) return scheduled(s.start, 'Between dates · resumes ' + fmtShortDay(s.start));
      }
      return ended();
    }

    /* Whole local days. */
    res.dayCount = dayDiff(start, end) + 1;
    if (today < start) return scheduled(start);
    if (today > end) return ended();
    res.dayIndex = dayDiff(start, today) + 1;
    return running(res.dayCount > 1 ? 'Running now · day ' + res.dayIndex + ' of ' + res.dayCount : 'Running today');
  }

  /* Short chip text for cards/popover: "Day 3 of 4", "Today", "Running now", "Upcoming"... */
  function chipText(s) {
    if (s.state === 'running') {
      if (s.timed) return 'Running now';
      if (s.sessionCount) return s.dayCount > 1 ? 'Part ' + s.session + ' · day ' + s.dayIndex + '/' + s.dayCount : 'Part ' + s.session + ' of ' + s.sessionCount;
      return s.dayCount > 1 ? 'Day ' + s.dayIndex + ' of ' + s.dayCount : 'Today';
    }
    if (s.state === 'scheduled' && /^Between/.test(s.label)) return 'Between dates';
    return s.short;
  }

  function formatOne(a, b, names) {
    if (a.y === b.y && a.m === b.m && a.d === b.d) return names[a.m - 1] + ' ' + a.d + ', ' + a.y;
    if (a.y === b.y && a.m === b.m) return names[a.m - 1] + ' ' + a.d + '–' + b.d + ', ' + a.y;
    if (a.y === b.y) return names[a.m - 1] + ' ' + a.d + ' – ' + names[b.m - 1] + ' ' + b.d + ', ' + a.y;
    return names[a.m - 1] + ' ' + a.d + ', ' + a.y + ' – ' + names[b.m - 1] + ' ' + b.d + ', ' + b.y;
  }

  /* "Dec 5–8, 2026", "Dec 30, 2026 – Jan 6, 2027", "Apr 10–12, 2026 & Apr 17–19, 2026" */
  function formatRange(ev, long) {
    var names = long ? MONTHS_LONG : MONTHS;
    var sessions = sessionsOf(ev);
    if (sessions) {
      return sessions.map(function (s) { return formatOne(parseYMD(s.start), parseYMD(s.end), names); }).join(' & ');
    }
    var a = parseYMD(normDate(ev.date) || '');
    if (!a) return '';
    var b = parseYMD(normDate(ev.end_date) || '') || a;
    return formatOne(a, b, names);
  }

  /*
   * Exact start instant, or null. Only returned when the event documents a
   * date, a clock time AND an explicit timezone — the only case where a
   * countdown is honest.
   */
  function startInstant(ev) {
    if (!ev || !validZone(ev.timezone)) return null;
    var t = String(ev.start_time || ev.time || '').match(/^\s*(?:doors\s+)?(\d{1,2}):(\d{2})/i);
    if (!t) return null;
    return zonedInstant(normDate(ev.date), t[1] + ':' + t[2], ev.timezone);
  }

  /* Build an event object from a card's data-* attributes. */
  function fromDataset(ds) {
    return {
      date: ds.start, end_date: ds.end, timezone: ds.tz,
      start_time: ds.startTime || '', end_time: ds.endTime || '',
      sessions: ds.sessions || null,
      stream_status: ds.streamStatus || '', replay_url: ds.replay ? '1' : ''
    };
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
    chipText: chipText,
    group: group,
    nextBroadcast: nextBroadcast,
    startInstant: startInstant,
    formatRange: formatRange,
    dateInZone: dateInZone,
    isStream: isStream,
    isSelfLiveLink: isSelfLiveLink,
    replayInfo: replayInfo,
    fromDataset: fromDataset
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VJSEventState = api;
})(typeof window !== 'undefined' ? window : this);
