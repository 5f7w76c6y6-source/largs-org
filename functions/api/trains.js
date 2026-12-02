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
 *   NOT the ferry. The board also lists the Cumbrae ferry (it is in the
 *   rail system for rail-and-sail tickets) and marks every sailing "On
 *   time". Nothing says that reflects the boat, so it is left out: the
 *   Ferry page shows CalMac's timetable and links to CalMac's own status.
 *
 * Licence: Rail Delivery Group data sharing agreement for "Live Departure
 * Board", Rail Data Marketplace, subscribed 2 Dec 2026. Free, no fair
 * usage limit, may be distributed; credit National Rail wherever shown.
 */

const URL_ = "https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails/LAR?numRows=9&timeWindow=119";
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
  };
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
    const res = await fetch(URL_, {
      headers: {
        "x-apikey": env.RDM_LDB_KEY,
        "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error("HTTP " + res.status + " from the Rail Data Marketplace");
    const d = await res.json();
    if (!d || d.crs !== "LAR" || !str(d.generatedAt)) throw new Error("the reply is not a board for Largs");
    const list = (v) => (Array.isArray(v) ? v : []).map(service).filter((s) => s.time && s.to);
    out = {
      ok: true,
      generatedAt: d.generatedAt,
      trains: list(d.trainServices),
      buses: list(d.busServices),
      messages: (Array.isArray(d.nrccMessages) ? d.nrccMessages : []).map(message).filter(Boolean),
    };
  } catch (e) {
    out = { ok: false, generatedAt: null, trains: [], buses: [], messages: [],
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
