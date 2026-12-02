/* GET /api/trains -- National Rail's live departure board for Largs.
 *
 * Read by the Trains page and the front-page tile, from the reader's
 * browser, same-origin. This function is the only thing that holds the
 * Rail Data Marketplace key (the Pages secret RDM_LDB_KEY) and the only
 * thing that talks to the Marketplace. The whole town shares one cached
 * copy, so however many people look, the Marketplace is asked at most
 * once a minute.
 *
 * It never throws. Whatever is wrong -- no key, the feed down, a reply in
 * a shape this does not know -- the answer is a calm {ok:false}, and the
 * page keeps saying what it can stand behind ("usually hourly").
 *
 * WHAT IS PASSED ON, AND WHAT IS NOT.
 *   Trains and rail replacement buses, with the times National Rail
 *   printed (HH:MM strings in station clock time -- never parsed here, so
 *   there is no timezone to get wrong), "expected" exactly as given
 *   ("On time", a time, "Delayed", "Cancelled"), platform, coaches, the
 *   stated reason, calling points, and the station's messages.
 *
 *   NOT the ferry, as far as the pages go. The board also lists the
 *   Cumbrae ferry (it is in the rail system for rail-and-sail tickets) and
 *   marks every sailing "On time". Nothing says that reflects the boat, so
 *   no page shows it: the Ferry page has CalMac's timetable and a link to
 *   CalMac's own status.
 *
 *   `ferryWatch` IS A TEST, NOT A FEATURE (2 Dec 2026). It carries those
 *   ferry entries so that, on a day CalMac report the Largs route
 *   disrupted, someone can open /api/trains and see whether National Rail
 *   changed anything. If it never does, delete the field. Nothing on the
 *   site may read it until that question is answered.
 *
 * Licence: Rail Delivery Group data sharing agreement for "Live Departure
 * Board", Rail Data Marketplace, subscribed 2 Dec 2026. Free, no fair
 * usage limit, may be distributed; credit National Rail wherever shown.
 */

/* FOUR HOURS, IN TWO REQUESTS (2 Dec 2026). The board looks at most 119
 * minutes ahead per request and can be offset by at most 119 more, so two
 * requests cover just under four hours and that is as far as this feed
 * can ever see. If the second fails, the first still stands and the
 * answer says it covers two hours. */
const BASE = "https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails/LAR?numRows=9&timeWindow=119";
const URLS = [BASE, BASE + "&timeOffset=119"];
const EDGE_TTL = 60;
const ERROR_TTL = 30;

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function place(list) {
  const names = (Array.isArray(list) ? list : []).map((l) => str(l && l.locationName)).filter(Boolean);
  return names.length ? names.join(" and ") : null;
}

function service(s) {
  const groups = Array.isArray(s.subsequentCallingPoints) ? s.subsequentCallingPoints : [];
  const points = groups.length && Array.isArray(groups[0].callingPoint) ? groups[0].callingPoint : [];
  const calls = points
    .map((c) => ({ name: str(c.locationName), time: str(c.st), expected: str(c.et), cancelled: c.isCancelled === true }))
    .filter((c) => c.name && c.time);
  const last = calls[calls.length - 1];
  const cancelled = s.isCancelled === true;
  return {
    time: str(s.std),
    expected: str(s.etd),
    cancelled,
    platform: cancelled ? null : str(s.platform),
    coaches: !cancelled && Number.isInteger(s.length) && s.length > 0 ? s.length : null,
    to: place(s.destination),
    reason: str(s.cancelReason) || str(s.delayReason),
    arrive: last ? { time: last.time, expected: last.expected } : null,
    calls: cancelled ? [] : calls,
    id: str(s.serviceID),
  };
}

async function board(url, key) {
  const res = await fetch(url, {
    headers: {
      "x-apikey": key,
      "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status + " from the Rail Data Marketplace");
  const d = await res.json();
  if (!d || d.crs !== "LAR" || !str(d.generatedAt)) throw new Error("the reply is not a board for Largs");
  return d;
}

// The two boards overlap by a minute or so; a service in both is kept once.
function merge(boards, field) {
  const seen = new Set(), out = [];
  for (const b of boards) {
    for (const raw of Array.isArray(b[field]) ? b[field] : []) {
      const s = service(raw);
      if (!s.time || !s.to) continue;
      const k = s.id || s.time + "|" + s.to;
      if (seen.has(k)) continue;
      seen.add(k);
      delete s.id;
      out.push(s);
    }
  }
  return out;
}

// Station messages arrive as small pieces of HTML. Tags out, the few
// entities National Rail uses decoded, nothing else trusted.
function message(m) {
  const raw = str(m && (m.Value || m.value));
  if (!raw) return null;
  const text = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 600) : null;
}

export async function onRequestGet({ request, env }) {
  // One cached copy whatever the caller sends: the key is the bare address,
  // so a query string or a "no-cache" from a browser cannot get past it.
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/trains", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let out;
  try {
    if (!env.RDM_LDB_KEY) throw new Error("no RDM_LDB_KEY secret on the Pages project");
    const got = await Promise.allSettled(URLS.map((u) => board(u, env.RDM_LDB_KEY)));
    if (got[0].status !== "fulfilled") throw got[0].reason;
    const boards = got.filter((g) => g.status === "fulfilled").map((g) => g.value);
    const d = boards[0];
    out = {
      ok: true,
      generatedAt: d.generatedAt,
      hours: boards.length === 2 ? 4 : 2,
      trains: merge(boards, "trainServices"),
      buses: merge(boards, "busServices"),
      messages: (Array.isArray(d.nrccMessages) ? d.nrccMessages : []).map(message).filter(Boolean),
      ferryWatch: merge(boards, "ferryServices").map((f) => ({ time: f.time, expected: f.expected, cancelled: f.cancelled, reason: f.reason })),
    };
  } catch (e) {
    out = { ok: false, generatedAt: null, hours: 0, trains: [], buses: [], messages: [], ferryWatch: [],
            lastError: { message: String((e && e.message) || e) } };
  }

  const res = new Response(JSON.stringify(out), {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=" + (out.ok ? EDGE_TTL : ERROR_TTL),
    },
  });
  try { await cache.put(cacheKey, res.clone()); } catch { /* cache is best-effort */ }
  return res;
}
