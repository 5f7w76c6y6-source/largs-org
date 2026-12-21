/* Node built-ins, for the stylesheet fingerprint below. */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/* Eleventy configuration.
 *
 * Eleventy reads everything under src/, runs the templates, and writes
 * plain HTML into _site/. Any JSON file in src/_data/ automatically
 * becomes a global variable in every template ("the data cascade"):
 * src/_data/today.json is available as `today`, events.json as
 * `events`, and so on. That one mechanism is the whole architecture —
 * scripts write JSON, templates read it, the output is static HTML.
 *
 * Every date filter below pins the timezone explicitly. GitHub's
 * build machines run on UTC, so "just format the date" would drift an
 * hour from Largs wall-clock time for half the year. Never format a
 * date in this project without going through one of these filters.
 */

const TZ = "Europe/London";

function toDate(value) {
  return value instanceof Date ? value : new Date(value);
}

// Format a date into named parts (weekday, day, month...) in UK time,
// so we can assemble strings exactly rather than trusting locale
// punctuation defaults.
function ukParts(value, options) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, ...options });
  return Object.fromEntries(
    formatter
      .formatToParts(toDate(value))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
}

module.exports = function (eleventyConfig) {
  // Copy src/assets/** to _site/assets/** untouched.

  /* ---- The stylesheet's fingerprint -------------------------------
   *
   * WHY THIS EXISTS. On 27 August 2026 a CSS change went out and did
   * not appear. The file was correct on the server -- curl proved it
   * byte for byte, identical on both hostnames -- but browsers were
   * holding a PARTIAL copy: Safari had parsed the first 33 lines and
   * nothing after. A purge of Cloudflare's cache did not clear it. Two
   * phones, a Mac and an iPad each behaved differently, and an
   * "Add to Home Screen" icon could only be fixed by deleting and
   * re-adding it. That is not something a resident can be asked to do.
   *
   * A stylesheet at a fixed URL gives you no way to force a refetch.
   * Hashing its contents into the filename does: every change produces
   * a URL no cache anywhere has ever seen, so a stale or truncated
   * entry becomes unreachable rather than merely unlucky. The old
   * name stops being emitted at all.
   *
   * `cssHref` is what the template asks for. The matching output file
   * is created by the passthrough copy below; both read the same
   * hash, so they cannot drift apart.
   *
   * DECLARED HERE, ABOVE THE PASSTHROUGH THAT USES IT. `const` is not
   * hoisted: when this block sat lower in the file, beside buildTime,
   * the passthrough referenced cssHash before it existed and every
   * build died with "Cannot access 'cssHash' before initialization".
   */
  const CSS_SRC = path.join(__dirname, "src", "assets", "css", "site.css");
  const cssHash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(CSS_SRC))
    .digest("hex")
    .slice(0, 10);
  const cssOut = `/assets/css/site.${cssHash}.css`;
  eleventyConfig.addGlobalData("cssHref", cssOut);

  eleventyConfig.addPassthroughCopy({ "src/assets": "assets" });

  /* Cloudflare Pages reads _headers from the site root. See the file
     itself for why the hashed assets are marked immutable. */
  eleventyConfig.addPassthroughCopy({ "src/_headers": "_headers" });
  /* Same for _redirects: permanent moves of published URLs, one per
     line, each with a note saying why. */
  eleventyConfig.addPassthroughCopy({ "src/_redirects": "_redirects" });
  /* The stylesheet again, under its fingerprinted name. The unhashed
     copy still lands via the line above; nothing links to it, and it
     can be dropped once nothing in the wild is asking for it. */
  eleventyConfig.addPassthroughCopy({
    "src/assets/css/site.css": `assets/css/site.${cssHash}.css`,
  });

  /* The redesign's two stylesheets, fingerprinted the same way and for the
     same reason (9 Dec 2026). shell.css is the header, menu, skyline and
     footer on every page; today-2.css is the front page's own. Templates
     ask for `shellHref` and `todayHref`. */
  for (const [name, key] of [["shell", "shellHref"], ["today-2", "todayHref"]]) {
    const src = path.join(__dirname, "src", "assets", "css", `${name}.css`);
    const hash = crypto.createHash("sha256").update(fs.readFileSync(src)).digest("hex").slice(0, 10);
    eleventyConfig.addGlobalData(key, `/assets/css/${name}.${hash}.css`);
    eleventyConfig.addPassthroughCopy({ [`src/assets/css/${name}.css`]: `assets/css/${name}.${hash}.css` });
  }

  // Roadworks filters. The date arithmetic lives here rather than in the
  // template because Nunjucks has no clean way to add days to a date, and
  // the workarounds go wrong at month ends. "soon" means: planned, with a
  // registered start date falling within a fortnight of the register's own
  // data date — not of today, because the data is only as fresh as the
  // overnight pull. Works with no registered start date can only ever
  // appear under "all", and the page says so.
  eleventyConfig.addFilter("filterWorks", function (items, view, dataDate) {
    const list = Array.isArray(items) ? items : [];
    if (view === "active") return list.filter((w) => w.status === "active");
    if (view === "nostart") return list.filter((w) => w.status === "planned" && !w.from);
    if (view === "soon") {
      const d = new Date(dataDate + "T12:00:00Z");
      if (isNaN(d)) return [];
      d.setUTCDate(d.getUTCDate() + 14);
      const cutoff = d.toISOString().slice(0, 10);
      // A floor as well as a ceiling. The register's status is the promoter's
      // own phase code, not a date calculation, so a work stays "proposed"
      // until someone moves it — and plenty never get moved. Without the
      // floor, a work that was due to start a fortnight ago still counts as
      // starting soon, which it plainly is not.
      return list.filter(
        (w) => w.status === "planned" && w.from && w.from >= dataDate && w.from <= cutoff
      );
    }
    return list;
  });


  // Evaluated once per build — the masthead dateline and "Updated"
  // stamp come from this, so a page built at 09:17 says 09:17.
  eleventyConfig.addGlobalData("buildTime", () => new Date().toISOString());


  // "15:45"
  // fx("/assets/img/bus.png") -> "/assets/img/festive/bus.png" while the
  // festive dressing is on (src/_data/festive.cjs) AND a picture of that
  // name is in src/assets/img/festive/. Otherwise the path comes back
  // untouched, so out of season, or for a picture with no festive twin,
  // the filter does nothing at all.
  const festiveState = require("./src/_data/festive.cjs");
  eleventyConfig.addFilter("fx", (src) => {
    const f = festiveState();
    const name = String(src || "").split("/").pop();
    return f.on && f.files.includes(name) ? `/assets/img/festive/${name}` : src;
  });

  eleventyConfig.addFilter("hhmm", (value) => {
    const p = ukParts(value, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return `${p.hour}:${p.minute}`;
  });

  // "Monday 3 August 2026"
  eleventyConfig.addFilter("dateLong", (value) => {
    const p = ukParts(value, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
  });

  // "Tue"
  eleventyConfig.addFilter("dow", (value) => ukParts(value, { weekday: "short" }).weekday);

  // "4"
  eleventyConfig.addFilter("dom", (value) => ukParts(value, { day: "numeric" }).day);

  // "Sep" — en-GB gives "Sept" for September; trim to three letters so
  // every month sits identically in the fixed-width event badge.
  eleventyConfig.addFilter("monthShort", (value) => ukParts(value, { month: "short" }).month.slice(0, 3));

  // "August 2026" — used to group the photo gallery by month.
  eleventyConfig.addFilter("monthYear", (value) => {
    const p = ukParts(value, { month: "long", year: "numeric" });
    return `${p.month} ${p.year}`;
  });

  // Build-time expiry for the events list: keep an item while today
  // (Largs wall-clock, not the build machine's UTC) is on or before
  // its last day — `until` for a multi-day span, otherwise its `date`.
  // The half-hourly rebuild makes yesterday's event disappear on its
  // own; no client JavaScript involved.
  // The top line of a What's On date badge, in three states.
  //
  //   FRI       within the week -- one such weekday between here and it
  //   DEC       further off, or a multi-day span
  //   JUN '27   a different calendar year
  //
  // The year matters more than it looks. "JUN 5" read in August 2026 is
  // not just vague, it reads as June just gone -- the wrong direction. The
  // apostrophe is load-bearing too: a bare "JUN 27" reads as the 27th.
  const badgeTop = (date, farOut) =>
    farOut ? ukParts(date, { month: "short" }).month.slice(0, 3)
           : ukParts(date, { weekday: "short" }).weekday;

  // Shown only when the event is not in the current year. "JUN 5" read in
  // August 2026 does not just lack a year -- it reads as June just gone,
  // which is the wrong direction. A "2026" on everything else would be
  // noise, so this is empty far more often than not.
  const badgeYear = (date, thisYear) => {
    const year = String(date).slice(0, 4);
    return year === String(thisYear) ? "" : year;
  };

  // A weekday badge only helps if there is one such weekday between here
  // and the event. Inside a week, "FRI 11" is unambiguous. Beyond it,
  // there are two Fridays and the reader needs the month instead.
  const BADGE_WEEKDAY_WITHIN_DAYS = 7;

  // `days` on a dated item: the weekdays a multi-day span is actually open,
  // as lowercase three-letter names (["tue","wed","thu","fri","sat"] for a
  // gallery shut on Sundays and Mondays). Absent = open every day of the
  // span, as before. It decides whether the item is "on today" (Today board,
  // the homepage count, What's On's "on now"); the span still lists on
  // What's On on every day until it ends. Any other value fails the build,
  // so a typo cannot quietly show a closed exhibition as open.
  const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  function daysOk(e, iso) {
    if (e.days === undefined || e.days === null) return true;
    if (!Array.isArray(e.days) || e.days.length === 0 || e.days.some((d) => !DAY_NAMES.includes(d)))
      throw new Error(`events.json item "${e.title}" (${e.date}): days must be a list of sun/mon/tue/wed/thu/fri/sat, got ${JSON.stringify(e.days)}`);
    return e.days.includes(DAY_NAMES[new Date(iso + "T12:00:00Z").getUTCDay()]);
  }

  // COMING UP (27 Nov 2026): the register's look-ahead on the roads out of
  // Largs is worked out overnight (fetch-data.mjs, buildAhead) but read at
  // every build, so the day is decided here. A row is listed up to and
  // including the day it starts. A closure "soon" starts within a week.
  const largsToday = () => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
    return `${p.year}-${p.month}-${p.day}`;
  };
  eleventyConfig.addFilter("aheadNow", (items) => {
    const today = largsToday();
    return (items || []).filter((w) => w.from >= today);
  });
  eleventyConfig.addFilter("aheadInGroup", (items, key) => (items || []).filter((w) => w.group === key));
  // The road closures among them, for the short block on the main view.
  eleventyConfig.addFilter("aheadClosures", (rows) => (rows || []).filter((w) => w.what === "Road closure"));
  eleventyConfig.addFilter("aheadClosuresSoon", (items) => {
    const today = largsToday();
    const limit = new Date(Date.parse(today + "T12:00:00Z") + 7 * 86400000).toISOString().slice(0, 10);
    return (items || []).filter((w) => w.what === "Road closure" && w.from >= today && w.from <= limit);
  });

  // inSeries: the dated items of one run of meetings. Used after `upcoming`
  // by the Council page for its "next meeting" line.
  eleventyConfig.addFilter("inSeries", (items, name) => (items || []).filter((e) => e.series === name));
  // trunkStretch (30 Nov 2026): Traffic Scotland's A78 events north or south
  // of Largs Main Street (55.796), for the answer box on Roadworks. An item's
  // `place` is the span of latitudes its sentence names, `lat` the feed's
  // own wider span. An event that straddles the town counts both ways, and
  // so does one with no position: better said twice than left out.
  eleventyConfig.addFilter("trunkStretch", (items, which) => (items || []).filter((t) => {
    if (t.road !== "A78") return false;
    const span = [].concat(t.place || t.lat || []).map(Number).filter(Boolean);
    if (!span.length) return true;
    return which === "north" ? Math.max(...span) > 55.796 : Math.min(...span) < 55.796;
  }));

  const SERIES_SHOWN = 3;
  eleventyConfig.addFilter("upcoming", (items) => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
    const today = `${p.year}-${p.month}-${p.day}`;
    const now = Date.parse(today + "T00:00:00Z");
    return (items || [])
      .filter((e) => (e.until || e.date) >= today)
      // SERIES (26 Nov 2026). Items sharing a `series` name are one body's
      // run of dated meetings (the Community Council's twelve a year). Only
      // the next SERIES_SHOWN of a run are listed, so a year of them does
      // not bury everything else; as one passes the next appears. Counted
      // here, after past dates are dropped. todayOnly is not affected.
      .filter((e, i, all) => !e.series
        || all.filter((o) => o.series === e.series && o.date < e.date).length < SERIES_SHOWN)
      // farOut is COMPUTED, never stored. Whether something is far out
      // depends on when you are reading it: a pantomime is months away in
      // August and this Thursday in December, and no field in a data file
      // can be both. Storing it left September showing "FRI 11" with no
      // month directly under an August entry.
      //
      // A span always shows the month: a weekday badge on a nine-day
      // festival names one of its nine days and implies the wrong thing.
      .map((e) => {
        const days = Math.round((Date.parse(e.date + "T00:00:00Z") - now) / 86400000);
        const farOut = Boolean(e.until) || days > BADGE_WEEKDAY_WITHIN_DAYS;
        // Running today. The badge still shows the START date -- on a
        // chronological list that is the useful anchor and the right sort
        // key -- so this carries the fact the badge cannot: that a span
        // which began days ago has not been missed. Same test todayOnly
        // uses, including `days`: a span open only on some weekdays (an
        // exhibition Tue-Sat) is not marked on now on a day it is shut.
        // daysOk runs for every item so a bad `days` value fails the build
        // even before the span starts.
        const openToday = daysOk(e, today);
        // CANCELLED (24 Nov 2026). `cancelled: true` keeps a called-off
        // event on What's On, marked, until its date has passed -- someone
        // who saw it listed here should learn that it is off -- but it is
        // never "on now", is left off the Today board (todayOnly below) and
        // is described to search engines as cancelled. Any value but true
        // fails the build, the same discipline as `days`.
        if (e.cancelled !== undefined && e.cancelled !== true)
          throw new Error(`events.json item "${e.title}" (${e.date}): cancelled must be true or left out, got ${JSON.stringify(e.cancelled)}`);
        const onNow = !e.cancelled && e.date <= today && (e.until || e.date) >= today && openToday;
        // WHAT TODAY'S EVENT IS DOING NOW (9 Dec 2026, Ian). `onNow` only
        // ever meant "dated today", and was printed as "On now" at 17:33
        // on a sing-along that ended at 15:00. dayState is what the page
        // prints instead:
        //   "now"    the time is a plain start-end and the Largs clock is
        //            between them;
        //   "over"   the same, and the end has passed;
        //   "today"  anything else dated today: not started, or a time
        //            with no end the site can read ("14:00", "11:00
        //            onwards", a multi-day run with its own hours).
        // It claims no more than the listing's own words support. Worked
        // out at each build, so it is at most 15 minutes behind.
        let dayState = "";
        if (onNow) {
          dayState = "today";
          const oneDay = !e.until || e.until === e.date;
          const m = /^(\d\d:\d\d)\s*[\u2013-]\s*(\d\d:\d\d)$/.exec(String(e.time || "").trim());
          if (oneDay && m && m[1] < m[2]) {
            const c = ukParts(new Date(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
            const clock = `${c.hour}:${c.minute}`;
            if (clock >= m[2]) dayState = "over";
            else if (clock >= m[1]) dayState = "now";
          }
        }
        return Object.assign({}, e, { farOut, onNow, dayState, badgeTop: badgeTop(e.date, farOut), badgeYear: badgeYear(e.date, p.year) });
      })
      // Date order, whatever order events.json is in: a show moved a year
      // (Rod Stewart Songbook, 5 Oct 2026) otherwise kept its old place
      // among the 2026 items. Start date first -- the same key the badge
      // shows -- then time, so a matinee lists before the evening show.
      // map() has already made a new array, so sorting it in place is safe.
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.time || "").localeCompare(String(b.time || "")));
  });

  // todayOnly: events whose date is exactly today (or a multi-day span
  // that includes today — date <= today <= until).
  eleventyConfig.addFilter("todayOnly", (items) => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
    const today = `${p.year}-${p.month}-${p.day}`;
    return (items || [])
      // A cancelled event is not on today: it is not counted and not shown here.
      .filter((e) => !e.cancelled && e.date <= today && (e.until || e.date) >= today && daysOk(e, today))
      // Today by definition -- so the badge is built from TODAY, not from
      // e.date. For a one-day event those are the same; for a multi-day
      // span they are not, and badging the start date printed a day that
      // had already passed under a heading that says "On today".
      //
      // Note this deliberately does not use `until`: an end date only
      // describes an unbroken run, so an event that skips weekends would
      // make an "until" badge wrong. The shape of the run is carried by
      // the human-written `time` string instead.
      .map((e) => Object.assign({}, e, {
        farOut: false,
        badgeTop: ukParts(new Date(), { weekday: "short" }).weekday,
        badgeDom: ukParts(new Date(), { day: "numeric" }).day,
      }));
  });

  // ---- Regular events (classes, clubs, weekly markets) -------------
  // A regular is a FIXTURE, not an event: it is never expanded into
  // dated occurrences and never joins the `upcoming` list. These two
  // filters read events.regulars — one groups them by day for the
  // What's On page, the other picks out today's for the Today board.
  //
  // A regular is "active" only within its term: on or after `from`,
  // on or before `until` (blank means indefinitely), and not on a date
  // listed in `except`. That is what stops the site advertising a class
  // that stopped running in June.

  const WEEKDAYS = ["monday","tuesday","wednesday","thursday","friday","saturday","sunday"];

  function ukToday() {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
    return `${p.year}-${p.month}-${p.day}`;
  }

  function isActive(r, today) {
    if (r.from && r.from > today) return false;
    if (r.until && r.until < today) return false;
    if ((r.except || []).includes(today)) return false;
    return true;
  }

  // `week` makes a regular MONTHLY: 1-4 = the nth such weekday of the
  // month, "last" = the last one. Absent = every week, as before. Any
  // other value fails the build, so a typo cannot silently turn a
  // monthly group into a weekly one.
  function weekOk(r, iso) {
    if (r.week === undefined || r.week === null || r.week === "") return true;
    // A list means "any of these": [1, 3] = first and third (5 Oct 2026).
    if (Array.isArray(r.week)) {
      if (r.week.length === 0) throw new Error(`events.json regular "${r.title}": week list is empty`);
      return r.week.some((w) => weekOk({ ...r, week: w }, iso));
    }
    const dom = Number(iso.slice(8, 10));
    if (r.week === "last") {
      const d = new Date(iso + "T12:00:00Z");
      const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      return dom + 7 > dim;
    }
    if ([1, 2, 3, 4].includes(r.week)) return Math.ceil(dom / 7) === r.week;
    throw new Error(`events.json regular "${r.title}": week must be 1, 2, 3, 4 or "last", got ${JSON.stringify(r.week)}`);
  }
  const ORDINAL = { 1: "first", 2: "second", 3: "third", 4: "fourth", last: "last" };
  // Next date a monthly regular meets, looking up to nine weeks ahead
  // and respecting from/until/except. null if none in that window.
  function nextOn(r, today) {
    const want = WEEKDAYS.indexOf(String(r.weekday || "").toLowerCase());
    const d = new Date(today + "T12:00:00Z");
    for (let i = 0; i < 63; i++, d.setUTCDate(d.getUTCDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      if ((d.getUTCDay() + 6) % 7 !== want) continue;
      if (isActive(r, iso) && weekOk(r, iso)) return iso;
    }
    return null;
  }

  // A regular whose term starts within the next ten weeks is shown on the
  // What's On page with a "starts …" note rather than hidden: September
  // is when people choose classes, and hiding them until day one is the
  // wrong kind of careful. The Today board still waits for the real start.
  const STARTS_SOON_DAYS = 70;
  function startsSoon(r, today) {
    if (!r.from || r.from <= today) return false;
    const limit = new Date(today + "T00:00:00Z");
    limit.setUTCDate(limit.getUTCDate() + STARTS_SOON_DAYS);
    return r.from <= limit.toISOString().slice(0, 10);
  }
  function startsLabel(iso) {
    const d = new Date(iso + "T12:00:00Z");
    return "starts " + d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" });
  }

  // regularsToday(regulars, brk) -> those running today, in Largs wall-clock
  // time. `brk` (21 Dec 2026) is a { starts, expires } break: inside it a
  // group is counted only if it has told us its dates, that is, it has an
  // `except` date in the break or `christmas: true`. See christmas.json.
  eleventyConfig.addFilter("regularsToday", (all, brk) => {
    const today = ukToday();
    const inBreak = brk && brk.starts <= today && today <= brk.expires;
    const regulars = !inBreak ? all : (all || []).filter((r) =>
      r.christmas === true || (r.except || []).some((d) => d >= brk.starts && d <= brk.expires));
    const dow = ukParts(new Date(), { weekday: "long" }).weekday.toLowerCase();
    return (regulars || []).filter(
      (r) => String(r.weekday || "").toLowerCase() === dow && isActive(r, today) && weekOk(r, today)
    );
  });

  // regularsByDay(regulars) -> [{ day: "Monday", items: [...] }, ...]
  // Monday first, days with nothing omitted, so the page never renders
  // an empty heading. Only currently-active regulars are included.
  // `brk` (21 Dec 2026) is the Christmas break, as for regularsToday.
  eleventyConfig.addFilter("regularsByDay", (regulars, brk) => {
    const today = ukToday();
    const live = (regulars || [])
      .filter((r) => isActive(r, today) || startsSoon(r, today))
      .map((r) => (startsSoon(r, today) ? { ...r, startsLabel: startsLabel(r.from) } : r))
      .map((r) => {
        if (r.week === undefined || r.week === null || r.week === "") return r;
        weekOk(r, today); // validates `week`; throws on a bad value
        const day = String(r.weekday || "").toLowerCase();
        const which = Array.isArray(r.week) ? r.week.map((w) => ORDINAL[w]).join(" and ") : ORDINAL[r.week];
        const freq = r.freq || `${which} ${day.charAt(0).toUpperCase() + day.slice(1)} of the month`;
        let n = nextOn(r, today);
        // No "next" date inside a break the group has not told us about.
        const inBrk = (d) => brk && d >= brk.starts && d <= brk.expires;
        if (n && inBrk(n) && r.christmas !== true && !(r.except || []).some(inBrk)) n = null;
        const nextLabel = n ? "next " + new Date(n + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" }) : "";
        return { ...r, freq, nextLabel };
      });
    return WEEKDAYS.map((day) => ({
      day: day.charAt(0).toUpperCase() + day.slice(1),
      items: live
        .filter((r) => String(r.weekday || "").toLowerCase() === day)
        .sort((a, b) => String(a.time || "").localeCompare(String(b.time || "")))
    })).filter((g) => g.items.length);
  });

  // WHAT'S ON, SHORTER ON A PHONE (16 Dec 2026)
  // markLater(events) -> the same list, each item marked `later` when it
  // starts after the END OF NEXT MONTH (in December: February onwards).
  // On a phone those fold under one row on What's on (site.css); the first
  // of them carries `laterFirst` and `laterSpan`, the months the folded
  // events cover ("February to May"). Computed at every build, never stored.
  // It was 21 days ahead for an hour on 16 Dec 2026; a month end is a rule
  // a reader can predict (Ian).
  // isUkToday("Wednesday") -> whether that is today's weekday in Largs,
  // so today's classes are the ones left open.
  eleventyConfig.addFilter("markLater", (items) => {
    const [y, m] = ukToday().split("-").map(Number);
    // Day 0 of the month after next is the last day of next month.
    const limit = new Date(Date.UTC(y, m + 1, 0, 12)).toISOString().slice(0, 10);
    const monthOf = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { month: "long", timeZone: "Europe/London" });
    const dates = (items || []).map((e) => String(e.date)).filter((d) => d > limit).sort();
    let span = "";
    if (dates.length) {
      const a = dates[0], b = dates[dates.length - 1];
      span = a.slice(0, 7) === b.slice(0, 7) ? monthOf(a) : monthOf(a) + " to " + monthOf(b);
    }
    let seen = false;
    return (items || []).map((e) => {
      const later = String(e.date) > limit;
      const laterFirst = later && !seen;
      if (later) seen = true;
      return { ...e, later, laterFirst, laterSpan: laterFirst ? span : "" };
    });
  });
  eleventyConfig.addFilter("isUkToday", (day) =>
    ukParts(new Date(), { weekday: "long" }).weekday.toLowerCase() === String(day || "").toLowerCase());
  // ROADWORKS, PLANNED WORKS FOLD ON A PHONE (16 Dec 2026)
  // markPlanned(works) -> the same list in the same order, each work that
  // is not under way marked `foldPlanned`, and the first of them
  // `foldFirst`, which is where roadworks.njk puts the row that opens them.
  eleventyConfig.addFilter("markPlanned", (items) => {
    let seen = false;
    return (items || []).map((w) => {
      const foldPlanned = w.status !== "active";
      const foldFirst = foldPlanned && !seen;
      if (foldPlanned) seen = true;
      return { ...w, foldPlanned, foldFirst };
    });
  });

  // ---- Issue register filters -------------------------------------
  // The register spans a year, so the Council corner pages need to slice
  // it three ways: by status (the filter pages), by meeting date (the
  // hub shows only the newest minutes), and newest first everywhere.
  // All three run at build time — the filter pages are real HTML files,
  // so they are bookmarkable and work with no client JavaScript.

  // byStatus(items, "completed") -> only completed items.
  // An empty status returns everything, which is how the "All items"
  // page is generated from the same template as the others.
  eleventyConfig.addFilter("byStatus", (items, status) => {
    if (!status) return items || [];
    return (items || []).filter((i) => i.status === status);
  });

  // recordedAt(items, "2025-11-20") -> items whose last mention was at
  // that meeting. Dates are plain ISO strings compared as strings, so
  // no timezone is involved and none of the date filters apply.
  eleventyConfig.addFilter("recordedAt", (items, date) =>
    (items || []).filter((i) => i.lastRecorded === date)
  );

  // currentNotices(items) -> public safety notices live today, in Largs
  // wall-clock time. Same build-time expiry discipline as `upcoming` for
  // events: the half-hourly rebuild drops a notice the day after it
  // expires with no client JavaScript and nothing to remember to remove.
  // Returns at most one — a stack of banners is wallpaper.
  eleventyConfig.addFilter("currentNotices", (items) => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit" });
    const today = `${p.year}-${p.month}-${p.day}`;
    return (items || [])
      .filter((n) => (n.starts || today) <= today && (n.expires || today) >= today)
      .slice(0, 1);
  });

  // plannedInForce(closures) -> the same list without any OVERNIGHT closure
  // (planned.json, `nights`) whose last night has already ended, by the
  // Largs clock at build time. `expires` is a calendar day, so on the
  // morning after the last night the closure was still "current" and the
  // Roadworks answer box said it was in force (seen 1 Dec 2026, six hours
  // after the road reopened). The notice itself hides by script at the
  // same moment; this is the build-time half.
  eleventyConfig.addFilter("plannedInForce", (items) => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const now = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
    return (items || []).filter((c) => {
      if (!Array.isArray(c.nights) || !c.nights.length || !c.closeTo) return true;
      const last = new Date([...c.nights].sort().pop() + "T12:00:00Z");
      last.setUTCDate(last.getUTCDate() + 1);
      return now < `${last.toISOString().slice(0, 10)} ${c.closeTo}`;
    });
  });

  // roadNews(planned.news) -> the item to show now, with the fields of its
  // current stage, in Largs wall-clock time (21 Dec 2026). At most one.
  // A stage runs from its `from` until the next begins; the item goes
  // after its `expires` day. See `_news` in planned.json.
  eleventyConfig.addFilter("roadNews", (items) => {
    const p = ukParts(new Date(), { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const day = `${p.year}-${p.month}-${p.day}`, now = `${day}T${p.hour}:${p.minute}`;
    return (items || [])
      .filter((n) => n.expires >= day)
      .map((n) => {
        const stage = (n.stages || []).filter((s) => s.from <= now).pop();
        return stage ? { ...n, ...stage } : null;
      })
      .filter(Boolean)
      .slice(0, 1);
  });

  // monthsBetween("2025-11-20", "2026-06-18") -> 6
  // Whole months between two ISO dates, used to decide whether an item's
  // last mention is far enough behind the newest minutes to warrant the
  // staleness line on its card. Computed at build time from the data that
  // is already there, so it can never itself go stale: an item that was
  // current last month becomes stale on its own as later minutes arrive,
  // with nothing to remember and nothing to maintain.
  eleventyConfig.addFilter("monthsBetween", (from, to) => {
    if (!from || !to) return 0;
    const [fy, fm] = String(from).split("-").map(Number);
    const [ty, tm] = String(to).split("-").map(Number);
    return (ty - fy) * 12 + (tm - fm);
  });

  // ---- Staleness, defined once --------------------------------------
  // "No recent update" is not a stored status. It is worked out here from
  // the dates: an OPEN item (raised or in progress) whose last mention is
  // STALE_MONTHS or more behind the newest minutes. Completed items are
  // never stale -- a settled matter has every reason not to be minuted
  // again, and saying so would be noise (22 of the first 43 were completed,
  // caught by Ian on 18 September 2026). One definition feeds both the line
  // on the card and the /council/no-update/ view, so they cannot disagree,
  // and no hand-set label can outlive the minutes that contradict it (as
  // one did on 14 August 2026). Whole months, same arithmetic as monthsBetween.
  const STALE_MONTHS = 6;
  const monthsApart = (from, to) => {
    if (!from || !to) return 0;
    const [fy, fm] = String(from).split("-").map(Number);
    const [ty, tm] = String(to).split("-").map(Number);
    return (ty - fy) * 12 + (tm - fm);
  };
  const isStaleItem = (item, latestMinutes) =>
    Boolean(item && latestMinutes) && item.status !== "completed"
    && monthsApart(item.lastRecorded, latestMinutes) >= STALE_MONTHS;
  eleventyConfig.addFilter("isStale", (item, latestMinutes) => isStaleItem(item, latestMinutes));
  eleventyConfig.addFilter("staleOnly", (items, latestMinutes) =>
    (items || []).filter((i) => isStaleItem(i, latestMinutes))
  );

  // newestFirst(items) -> sorted by last recorded, most recent first.
  // Copies before sorting: Array.prototype.sort mutates, and mutating
  // the data cascade would leak the order into every other template.
  eleventyConfig.addFilter("newestFirst", (items) =>
    [...(items || [])].sort((a, b) =>
      String(b.lastRecorded).localeCompare(String(a.lastRecorded))
    )
  );

  // ---- External links open a new tab --------------------------------
  // Site rule, applied at build time so no link can ever be missed:
  // external links (href starting http/https) open in a new tab with
  // rel="noopener"; internal links, anchors and mailtos never do. The
  // reason is the audience: a reader who follows a timetable link and
  // then fights an unfamiliar site's back button loses their place —
  // VesselFinder taught us this, eating two or three taps to return.
  // A new tab keeps Largs exactly where they left it. Links that
  // already carry a target= are left untouched.
  eleventyConfig.addTransform("externalLinks", function (content) {
    if (!(this.page.outputPath || "").endsWith(".html")) return content;
    return content.replace(/<a\s[^>]*>/g, (tag) => {
      if (!/href="https?:\/\//.test(tag)) return tag;
      if (/target=/.test(tag)) return tag;
      return tag.replace(/>$/, ' target="_blank" rel="noopener">');
    });
  });

  return {
    dir: {
      input: "src",
      includes: "_includes",
      output: "_site"
    }
  };
};
