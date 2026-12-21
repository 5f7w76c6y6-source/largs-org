/* Build-time data fetch for the "Largs today" board.
 *
 * Runs before every Eleventy build (locally via `npm run fetch`, in CI
 * as a workflow step). Fetches live data and writes src/_data/today.json,
 * which the templates read through Eleventy's data cascade. The deployed
 * page is pure HTML — no JavaScript runs in visitors' browsers.
 *
 * Resilience rule: a flaky API must never kill a deploy. Each source is
 * fetched independently; on failure we keep whatever value the previous
 * build baked in and log a warning. The exit code is always 0.
 *
 * Tides have a three-step fallback chain:
 *   UKHO Admiralty (if ADMIRALTY_KEY is set) → Open-Meteo ocean model
 *   → previous build's values.
 * The ADMIRALTY_KEY comes from the environment: a GitHub Actions secret
 * in CI (setting it is the go-live switch, once UKHO's written blessing
 * for the display pattern arrives), or `read -s` + `export` in a local
 * terminal for private testing. Never commit it, never echo it.
 *
 * Timezone rule: GitHub's runners are UTC. The marine request asks for
 * `timeformat=unixtime` (epoch seconds — unambiguous everywhere); UKHO
 * date-times are documented as UTC but arrive without a trailing "Z",
 * so we append one before parsing (see loadTidesUKHO). Never call Date
 * methods that depend on the machine's local timezone in this script.
 *
 * ---- Seams still open (each needs a key or a parse, wired the same way):
 *
 * TODO ferry: CalMac Largs–Cumbrae service status (no public JSON feed;
 *   fetch and parse their service-status page here, server-side).
 *
 * Roadworks are implemented below via the Scottish Road Works Register
 * open data (OGL v3) — see the roadworks section for the design.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TZ = "Europe/London";
const DATA_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "_data",
  "today.json"
);

// Largs seafront for the weather model; a point out in the Fairlie
// channel for the marine model, so the ocean grid resolves to water.
const WEATHER_POINT = { lat: 55.795, lon: -4.871 };
const MARINE_POINT = { lat: 55.78, lon: -4.92 };

/* ---------- helpers ---------- */

async function fetchJSON(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.json();
}

function currentLondonHour() {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: TZ
    }).format(new Date())
  );
}

// WMO weather codes -> plain words. The audience skews older: words,
// not icons, and no meteorology jargon.
function describe(code, isDay) {
  const map = {
    0: isDay ? "Sunny" : "Clear",
    1: isDay ? "Mostly sunny" : "Mostly clear",
    2: "Bright spells",
    3: "Overcast",
    45: "Fog",
    48: "Freezing fog",
    51: "Light drizzle",
    53: "Drizzle",
    55: "Heavy drizzle",
    56: "Freezing drizzle",
    57: "Freezing drizzle",
    61: "Light rain",
    63: "Rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Freezing rain",
    71: "Light snow",
    73: "Snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Showers",
    81: "Showers",
    82: "Heavy showers",
    85: "Snow showers",
    86: "Snow showers",
    95: "Thundery",
    96: "Thunder, hail",
    99: "Thunder, hail"
  };
  return map[code] || "—";
}

function compass(degrees) {
  const points = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return points[Math.round(degrees / 22.5) % 16];
}

/* Eight plain-English names for the tile — the sixteen-point rose is
   forecast-speak; "North-westerly" is what a person says. compass()
   stays for anything that wants the abbreviation. */
function windName(degrees) {
  const names = ["Northerly", "North-easterly", "Easterly", "South-easterly",
                 "Southerly", "South-westerly", "Westerly", "North-westerly"];
  return names[Math.round(degrees / 45) % 8];
}

/* ---------- weather ---------- */

async function loadWeather() {
  const url =
    "https://api.open-meteo.com/v1/forecast" +
    `?latitude=${WEATHER_POINT.lat}&longitude=${WEATHER_POINT.lon}` +
    "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,is_day" +
    "&hourly=precipitation_probability,weather_code" +
    "&daily=sunrise,sunset" +
    "&forecast_days=1&wind_speed_unit=mph&timezone=Europe%2FLondon";

  const data = await fetchJSON(url);
  const current = data.current;
  let description = describe(current.weather_code, current.is_day === 1);

  if (current.weather_code < 51) {
    const hour = currentLondonHour();
    const window = (data.hourly?.precipitation_probability ?? [])
      .slice(hour, hour + 8)
      .filter((p) => p != null);
    if (window.length && Math.max(...window) >= 55) {
      description += ", shower later";
    }
  }

  const hhmm = iso => iso ? iso.slice(11, 16) : null;

  return {
    ok: true,
    tempC: Math.round(current.temperature_2m),
    description,
    // The WMO code and day flag drive the condition glyph on the tile.
    // The glyph depicts the sky RIGHT NOW; `description` may carry a
    // forecast clause ("...shower later") that the glyph deliberately
    // does not show. Words forecast, the picture depicts.
    code: current.weather_code,
    isDay: current.is_day === 1,
    windMph: Math.round(current.wind_speed_10m),
    windDir: compass(current.wind_direction_10m),
    windName: windName(current.wind_direction_10m),
    feelsLine:
      Number.isFinite(current.apparent_temperature) &&
      Math.round(current.apparent_temperature) !== Math.round(current.temperature_2m)
        ? "Feels like " + Math.round(current.apparent_temperature) + "\u00B0"
        : "",
    sunrise: hhmm(data.daily?.sunrise?.[0]),
    sunset:  hhmm(data.daily?.sunset?.[0]),
    outlook: buildOutlook(data, current)
  };
}

/* The next eight hours as four two-hour blocks, anchored to even hours
 * so the first block contains the hour you are standing in: at 14:20
 * the row reads 14:00, 16:00, 18:00, 20:00.
 *
 * Each block takes the HIGHEST WMO code of its two hours. The code table
 * is roughly ordered by severity — clear(0) < cloud(3) < drizzle(51) <
 * rain(61) < snow(71) < showers(80) < thunder(95) — so the max is a
 * one-line way of saying "if there is rain in this block, show rain".
 * A shower at 15:40 must not be hidden by sunshine at 15:00.
 *
 * Day or night is decided per block against today's sunrise and sunset,
 * not against the current moment, so the 20:00 block gets a moon on an
 * evening when the sun sets at 20:56 and it has not set yet.
 */
function hhmmToMin(iso) {
  if (typeof iso !== "string" || iso.length < 16) return null;
  return Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
}

function buildOutlook(data, current) {
  const codes = data.hourly?.weather_code;
  const times = data.hourly?.time;
  if (!Array.isArray(codes) || !Array.isArray(times)) return [];

  // Anchor to the NEXT even hour, not the current one. The tile's main
  // glyph already shows the sky right now; a block labelled 14:00 at
  // 14:23 would repeat it and spend a slot saying nothing new. Starting
  // at the next boundary makes the row purely "what is coming".
  const hourNow = currentLondonHour();
  const start = hourNow + (2 - (hourNow % 2));

  // Compare in MINUTES, not hours. Comparing hours throws away the
  // minutes of sunrise and sunset, so any block starting in the same
  // hour as either is mislabelled: with sunset at 20:56, the 20:00
  // block failed the test `20 < 20` and was drawn as night.
  const riseM = hhmmToMin(data.daily?.sunrise?.[0]);
  const setM  = hhmmToMin(data.daily?.sunset?.[0]);

  const blocks = [];
  for (let b = 0; b < 4; b++) {
    const h = start + b * 2;
    const i = times.findIndex((t) => Number(t.slice(11, 13)) === (h % 24));
    if (i === -1) break;
    const pair = [codes[i], codes[i + 1]].filter((c) => c != null);
    if (!pair.length) break;
    blocks.push({
      hour: String(h % 24).padStart(2, "0") + ":00",
      code: Math.max(...pair),
      isDay: riseM != null && setM != null
        ? (h % 24) * 60 >= riseM && (h % 24) * 60 < setM
        : true
    });
  }
  return blocks;
}

/* ---------- tides: UKHO Admiralty (authoritative) ---------- */
/* UK Tidal API, Discovery tier: high/low water events for a pinned
 * station (1 call per build ≈ 1,500 a month against the 10,000
 * limit). Date-times are documented as UTC
 * but carry no timezone suffix, so a "Z" is appended before parsing —
 * verify the first wired-up run against ADMIRALTY EasyTide, which
 * draws on the same predictions and should agree to the minute.
 */

const UKHO_BASE = "https://admiraltyapi.azure-api.net/uktidalapi/api/V1";

// UKHO's 608 stations include no Largs. The pick is MILLPORT (0398):
// directly across the channel on Great Cumbrae, the same body of
// water, and the reference gauge for this stretch of the Clyde —
// differences from the Largs shore are minutes at most. Verified
// against the live /Stations list on 4 Aug 2026. To re-derive: GET
// /Stations with the subscription key and search the Clyde names
// (nearby alternatives: Wemyss Bay 0399A, GREENOCK 0404).
const UKHO_STATION_ID = "0398";
const UKHO_STATION_NAME = "Millport";

async function loadTidesUKHO(key) {
  const headers = { "Ocp-Apim-Subscription-Key": key };

  const raw = await fetchJSON(`${UKHO_BASE}/Stations/${UKHO_STATION_ID}/TidalEvents?duration=3`, headers);

  const cutoff = Date.now() - 10 * 60 * 1000;
  const upcoming = raw
    .filter((event) => event && event.DateTime && event.EventType)
    .map((event) => {
      // Append "Z" unless an explicit offset is already present.
      const hasOffset = /[Zz]$|[+-]\d{2}:?\d{2}$/.test(event.DateTime);
      const t = Date.parse(hasOffset ? event.DateTime : event.DateTime + "Z");
      return {
        type: event.EventType === "HighWater" ? "High" : "Low",
        t
      };
    })
    .filter((event) => Number.isFinite(event.t) && event.t > cutoff)
    .sort((a, b) => a.t - b.t)
    .slice(0, 5)
    .map((event) => ({ type: event.type, time: new Date(event.t).toISOString() }));

  if (upcoming.length < 3) throw new Error("fewer than 3 upcoming tide events returned");

  return { ok: true, source: "ukho", station: UKHO_STATION_NAME, events: upcoming };
}

/* ---------- tides: Open-Meteo ocean model (fallback) ---------- */
/* Hourly sea level including tides; we find local maxima/minima and
 * sharpen each turning point by fitting a parabola through the three
 * surrounding samples — good to a few minutes. Model data, fine for a
 * glance at the prom; the UKHO path above replaces it when a key and
 * UKHO's blessing both exist. */

function tideEvents(timesSeconds, heights) {
  const points = [];
  for (let i = 0; i < timesSeconds.length; i++) {
    if (typeof heights[i] === "number") {
      points.push({ t: timesSeconds[i] * 1000, v: heights[i] });
    }
  }

  const raw = [];
  for (let j = 1; j < points.length - 1; j++) {
    const a = points[j - 1].v;
    const b = points[j].v;
    const c = points[j + 1].v;
    const isMax = b > a && b >= c;
    const isMin = b < a && b <= c;
    if (!isMax && !isMin) continue;

    // Parabola vertex offset in hours, clamped to ±1 sample.
    const denominator = a - 2 * b + c;
    let offset = Math.abs(denominator) > 1e-9 ? (0.5 * (a - c)) / denominator : 0;
    offset = Math.max(-1, Math.min(1, offset));

    raw.push({
      type: isMax ? "High" : "Low",
      t: points[j].t + offset * 3600000,
      v: b
    });
  }

  // Enforce High/Low alternation — model noise can produce twin peaks;
  // keep the more extreme of any same-type pair.
  const clean = [];
  for (const event of raw) {
    const previous = clean[clean.length - 1];
    if (previous && previous.type === event.type) {
      const keepNew = event.type === "High" ? event.v > previous.v : event.v < previous.v;
      if (keepNew) clean[clean.length - 1] = event;
    } else {
      clean.push(event);
    }
  }
  return clean;
}

/* Pick the slice of the hourly series to draw: from three hours behind
 * nowMs to twenty-four ahead. Returns [start, end) indices for slice().
 * Pure and boring on purpose — it has a unit test. */
function curveWindow(timesSeconds, nowMs) {
  const lo = nowMs - 3 * 3600e3;
  const hi = nowMs + 24 * 3600e3;
  let start = 0;
  while (start < timesSeconds.length && timesSeconds[start] * 1000 < lo) start++;
  let end = start;
  while (end < timesSeconds.length && timesSeconds[end] * 1000 <= hi) end++;
  return [start, end];
}

/* Compress the hourly sea-level series into a small SVG-ready curve.
 * Geometry is computed here, at fetch time, so the template stays
 * arithmetic-free and today.json stays compact: one decimal place per
 * coordinate. The "now" dot is baked at fetch time too — on a 240px /
 * 3-day scale the half-hourly rebuild moves it under 2px, well inside
 * the model badge's honesty. UKHO Discovery has no hourly series, so
 * that path simply carries no curve — which structurally enforces the
 * consistent-pairs rule: a model curve can never sit beside UKHO times. */
function buildCurve(timesSeconds, heights, nowMs) {
  const pts = [];
  for (let i = 0; i < timesSeconds.length; i++) {
    if (typeof heights[i] === "number") {
      pts.push({ t: timesSeconds[i] * 1000, v: heights[i] });
    }
  }
  if (pts.length < 12) return null;

  const W = 240, H = 56, PAD = 4;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  let vMin = Infinity, vMax = -Infinity;
  for (const p of pts) {
    if (p.v < vMin) vMin = p.v;
    if (p.v > vMax) vMax = p.v;
  }
  if (!(t1 > t0) || !(vMax > vMin)) return null;

  const x = (t) => ((t - t0) / (t1 - t0)) * W;
  const y = (v) => H - PAD - ((v - vMin) / (vMax - vMin)) * (H - 2 * PAD);
  const r1 = (n) => Math.round(n * 10) / 10;

  const line = pts.map((p) => `${r1(x(p.t))},${r1(y(p.v))}`).join(" ");
  const area = `0,${H} ${line} ${W},${H}`;

  const curve = { w: W, h: H, line, area };
  if (nowMs > t0 && nowMs < t1) {
    let i = 1;
    while (i < pts.length - 1 && pts[i].t < nowMs) i++;
    const a = pts[i - 1], b = pts[i];
    const f = b.t > a.t ? (nowMs - a.t) / (b.t - a.t) : 0;
    curve.nowX = r1(x(nowMs));
    curve.nowY = r1(y(a.v + (b.v - a.v) * f));
  }
  return curve;
}

async function loadTidesModel() {
  const url =
    "https://marine-api.open-meteo.com/v1/marine" +
    `?latitude=${MARINE_POINT.lat}&longitude=${MARINE_POINT.lon}` +
    "&hourly=sea_level_height_msl&current=sea_surface_temperature&forecast_days=3&timeformat=unixtime";

  const data = await fetchJSON(url);
  const events = tideEvents(data.hourly.time, data.hourly.sea_level_height_msl);

  // Window the drawn curve to the story the tile actually tells: a
  // three-hour lead-in so the "now" dot has an approach, then the next
  // 24 hours — which by construction contains the three timings
  // printed above it, whatever hour the build runs. Two humps, no
  // seismograph, nothing drawn that isn't spoken for. The events table
  // still sees the full three-day series.
  const nowMs = Date.now();
  const [wStart, wEnd] = curveWindow(data.hourly.time, nowMs);
  const curve = buildCurve(
    data.hourly.time.slice(wStart, wEnd),
    data.hourly.sea_level_height_msl.slice(wStart, wEnd),
    nowMs
  );

  const cutoff = Date.now() - 10 * 60 * 1000;
  const upcoming = events
    .filter((event) => event.t > cutoff)
    .slice(0, 5)
    .map((event) => ({ type: event.type, time: new Date(event.t).toISOString() }));

  if (upcoming.length < 3) throw new Error("fewer than 3 upcoming tide events in model data");

  const seaTempC = data.current?.sea_surface_temperature != null
    ? Math.round(data.current.sea_surface_temperature)
    : null;
  return { ok: true, source: "open-meteo", events: upcoming, curve, seaTempC };
}

/* ---------- tides: dispatcher ---------- */

async function loadTides() {
  const key = process.env.ADMIRALTY_KEY;
  if (key) {
    try {
      return await loadTidesUKHO(key);
    } catch (error) {
      console.warn(`tides: UKHO failed (${error.message}) — falling back to ocean model`);
    }
  }
  return loadTidesModel();
}

/* ---------- roadworks: Scottish Road Works Register ---------- */
/* Open data (OGL v3) from the statutory register. The downloads site
 * is a Django app fronting Azure blob storage with short-lived signed
 * links, so nothing has a stable file URL — instead we ask its API:
 *   GET  .../export/api/v1/files/        -> JSON list: name, size, date
 *   GET  .../export/api/v1/file/NAME/    -> tiny JSON envelope holding
 *                                            a signed blob URL
 * (behaviour verified against the live service, 4 Aug 2026; the
 * downloader below also handles a direct redirect or direct bytes, in
 * case the service changes its mind).
 *
 * Per the format spec (Data Extract v2.02), each daily file contains
 * the FULL history of every Activity touched that day, and "if
 * attempting to find the latest position for a particular Activity,
 * simply use the most recent occurrence" — so we ingest a rolling
 * window (the newest two monthly archives plus the current dailies,
 * chosen from what the list actually offers), dedupe by Activity ID
 * with latest-wins, and keep phases In Progress on Largs streets.
 * Yearly and Historical archives (hundreds of MB) are deliberately
 * ignored: the ~9-week window is the policy.
 *
 * Citizenship: monthly archives are 40–50 MB and change once a day.
 * The tiny list is fetched every build; the heavy pull happens only
 * when the list shows something newer than the cached distillate in
 * .cache/srwr-state.json, which the Actions cache carries between
 * runs. Total failure falls back to the cached state, then to the
 * previous build's values.
 */

const SRWR_API = "https://downloads.srwr.scot/export/api/v1/";
const SRWR_LIST_URL = SRWR_API + "files/";
const SRWR_FILE_URL = SRWR_API + "file/"; // + "NAME.zip/"
const SRWR_SCHEMA = 5; // bump when the distillate shape or filter changes: forces one fresh heavy pull
const SRWR_MONTHS_BACK = 2; // window: ~9 weeks; works untouched in the
                            // register for longer are rare — notices
                            // and inspections keep live records moving.
const SRWR_CACHE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".cache",
  "srwr-state.json"
);

// Bounding box for Largs in British National Grid metres (easting,
// northing) — generous enough for the town plus Routenburn/Netherhall,
// tight enough to exclude Fairlie and Skelmorlie. Tune here if edge
// streets are missed.
const LARGS_BBOX = { eMin: 218500, eMax: 223000, nMin: 656000, nMax: 663500 };
const LARGS_RE = /\bLARGS\b/i;

const SRWR_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

// Traffic Management Type codes (spec: Traffic Management Types table),
// current-use codes only, phrased for the tile.
const SRWR_TM = {
  "06": "Road closure",
  "31": "Road narrowing",
  "32": "Temporary lights",
  "33": "Convoy working",
  "34": "Stop/go boards",
  "35": "Priority working",
  "36": "Give and take",
  "37": "Lane closure",
  "38": "Hard shoulder closed",
  "39": "Slip road closed",
  "40": "Contraflow",
  "41": "Footway works"
};

// Activity Category (Works Type) fallbacks when no TM type is recorded.
const SRWR_CATEGORY = {
  "01": "Minor works", "02": "Minor works", "03": "Minor works",
  "04": "Major works", "05": "Roadworks", "06": "Urgent works",
  "07": "Emergency works", "09": "Remedial works", "10": "Remedial works",
  "16": "Road restriction", "22": "Event"
};

/* Minimal ZIP reader — enough for these archives (stored or deflated
 * entries, < 4 GB). A zip is a table of contents at the end pointing
 * at deflate streams; Node's zlib does deflate, we do the table. */
function unzipEntries(buf) {
  let eocd = -1;
  const scanStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file (no end-of-central-directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    entries.push({
      name,
      read() {
        if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error("bad zip local header");
        const lNameLen = buf.readUInt16LE(localOff + 26);
        const lExtraLen = buf.readUInt16LE(localOff + 28);
        const start = localOff + 30 + lNameLen + lExtraLen;
        const data = buf.subarray(start, start + compSize);
        if (method === 0) return data;
        if (method === 8) return inflateRawSync(data);
        throw new Error(`unsupported zip compression method ${method}`);
      }
    });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/* Streaming CSV parser (RFC 4180: quoted fields may contain commas,
 * newlines, and doubled quotes). Stateful so multi-hundred-MB files can
 * be fed in chunks without ever holding one giant string — V8 caps
 * strings around 512 MB and the inflated monthly archives flirt with
 * that. */
class CSVParser {
  constructor(onRow) {
    this.onRow = onRow;
    this.field = "";
    this.row = [];
    this.inQuotes = false;
    this.closingQuote = false; // saw a quote at a chunk boundary; is it an escape?
  }
  push(s) {
    let i = 0;
    const n = s.length;
    if (this.closingQuote) {
      this.closingQuote = false;
      if (s[0] === '"') { this.field += '"'; this.inQuotes = true; i = 1; }
      else { this.inQuotes = false; }
    }
    while (i < n) {
      if (this.inQuotes) {
        let start = i;
        while (i < n && s[i] !== '"') i++;
        this.field += s.slice(start, i);
        if (i < n) {
          if (i + 1 === n) { this.closingQuote = true; i++; }
          else if (s[i + 1] === '"') { this.field += '"'; i += 2; }
          else { this.inQuotes = false; i++; }
        }
      } else {
        const c = s[i];
        if (c === '"' && this.field === "") { this.inQuotes = true; i++; }
        else if (c === ",") { this.row.push(this.field); this.field = ""; i++; }
        else if (c === "\n") { this.row.push(this.field); this.field = ""; this.onRow(this.row); this.row = []; i++; }
        else if (c === "\r") { i++; }
        else {
          let start = i;
          while (i < n) {
            const ch = s[i];
            if (ch === "," || ch === "\n" || ch === "\r" || ch === '"') break;
            i++;
          }
          this.field += s.slice(start, i);
        }
      }
    }
  }
  end() {
    if (this.closingQuote) { this.inQuotes = false; this.closingQuote = false; }
    if (this.field !== "" || this.row.length) { this.row.push(this.field); this.onRow(this.row); this.row = []; this.field = ""; }
  }
}

// Feed a Buffer to a CSVParser in slices without splitting a UTF-8
// character across the boundary.
function feedBuffer(buf, parser, chunkBytes = 32 * 1024 * 1024) {
  let start = 0;
  while (start < buf.length) {
    let end = Math.min(start + chunkBytes, buf.length);
    while (end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
    parser.push(buf.toString("utf8", start, end));
    start = end;
  }
  parser.end();
}

function geomInBbox(wkt) {
  if (!wkt) return false;
  const re = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(wkt)) !== null) {
    const e = Number(m[1]);
    const n = Number(m[2]);
    if (e >= LARGS_BBOX.eMin && e <= LARGS_BBOX.eMax && n >= LARGS_BBOX.nMin && n <= LARGS_BBOX.nMax) return true;
  }
  return false;
}

/* The register writes in shorthand — O/S, Jcn, NB & SB, work-package
   prefixes, town-and-postcode tails. This translates it into the words a
   person would say, cuts multi-workpoint lists to their first point, and
   strips debris BEFORE truncating so the ellipsis never spends its budget
   on a postcode. The register's own typos are left alone: we translate
   its shorthand, we do not correct its record. */
function cleanRegisterText(text) {
  let t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  t = t.split(";")[0];
  t = t.replace(/^wp\s*\d+\s*[:\-]\s*/i, "");
  t = t.replace(/^\(\s*largs\s*\)\s*[-\u2013:]?\s*/i, "");
  // Shouty raws are normalised FIRST — the dictionary's lowercase output
  // otherwise dilutes the uppercase ratio and the fix never fires.
  const letters0 = t.replace(/[^A-Za-z]/g, "");
  const upper0 = letters0.replace(/[^A-Z]/g, "");
  if (letters0.length > 3 && upper0.length / letters0.length > 0.6) {
    t = t.toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (all, pre, ch) => pre + ch.toUpperCase());
  }
  t = t.replace(/\bjcn\s*\.?\s*of\b|\bjcnof\b/gi, "junction of");
  t = t.replace(/\bjcns?\.?(?=\s|$)/gi, "junction");
  t = t.replace(/\bjcts?\.?(?=\s|$)/gi, "junction");
  t = t.replace(/\bo\/s\b/gi, "outside");
  // These must run BEFORE the "/" → " and " rule below, or the register's
  // f/path becomes "f and path", which is how it reached the page.
  t = t.replace(/\bf\s*\/\s*path\b/gi, "footpath");
  t = t.replace(/\bf\s*\/\s*w\b/gi, "footway");
  t = t.replace(/\bc\s*\/\s*w\b/gi, "carriageway");
  t = t.replace(/\blhs\b/gi, "left-hand side");
  t = t.replace(/\brhs\b/gi, "right-hand side");
  t = t.replace(/\bopp\.?(?=\s|$)/gi, "opposite");
  t = t.replace(/\bnb\s*&\s*sb\b/gi, "northbound and southbound");
  t = t.replace(/\bno\.?\s*(?=\d)/gi, "number ");
  t = t.replace(/\s*\+\s*/g, " and ");
  t = t.replace(/\s*&\s*/g, " and ");
  t = t.replace(/\s*\/\s*/g, " and ");
  t = t.replace(/,(?=\S)/g, ", ");
  for (let i = 0; i < 6; i++) {
    t = t.replace(/[\s,;.]+$/, "");
    t = t.replace(/[,\s]+ka\d{1,2}(\s*\d[a-z]{0,2})?$/i, "");
    t = t.replace(/[,\s]+largs$/i, "");
    t = t.replace(/[,\s]+(north\s+)?ayrshire$/i, "");
    t = t.replace(/[,\s]+(united kingdom|uk|scotland)$/i, "");
  }
  t = t.replace(/,\s*largs\s*(?=,)/gi, "");
  t = t.replace(/\bLargs\b ?/g, "");
  t = t.replace(/\s*,\s*,+\s*/g, ", ").replace(/\s+/g, " ").trim();
  t = t.replace(/^[,\s]+/, "");
  t = t.replace(/\b(To|Of|At|And|From|With|Past|On|The|In)\b/g,
    (word, p1, offset) => (offset === 0 ? word : word.toLowerCase()));
  t = t.replace(/, ([a-z])(?=[a-z]{2})/g, (m, ch) => ", " + ch.toUpperCase());
  return t;
}

function tidyLocation(text, street) {
  let t = cleanRegisterText(text);
  const s = cleanRegisterText(street || "");
  if (s) {
    const key = s.split(/\s+/)[0].toLowerCase();
    if (!t) t = s;
    else if (key.length > 1 && !t.toLowerCase().includes(key)) t = t + ", " + s;
  }
  if (t) t = t[0].toUpperCase() + t.slice(1);
  t = t.replace(/[\s.]+$/, "");
  if (t.length > 44) {
    let cut = t.slice(0, 43);
    const sp = cut.lastIndexOf(" ");
    if (sp > 24) cut = cut.slice(0, sp);
    t = cut.replace(/[\s,]+$/, "") + "\u2026";
  }
  return t;
}

function firstDateOf(...values) {
  for (const v of values) {
    const d = (v || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  }
  return "";
}

function lastDayOfMonth(y, m) {
  return `${y}-${String(m).padStart(2, "0")}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
}


// The register publishes dates as DD/MM/YYYY.
function parseUKDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((s || "").trim());
  return m ? { y: +m[3], mo: +m[2], d: +m[1] } : null;
}
function isoOf(y, mo, d) {
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function minusOneDay(y, mo, d) {
  const t = new Date(Date.UTC(y, mo - 1, d));
  t.setUTCDate(t.getUTCDate() - 1);
  return isoOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/* Turn the register's file list into a pull plan: the newest
 * SRWR_MONTHS_BACK monthly archives plus all current dailies, in
 * chronological order (so latest-occurrence-wins falls out naturally),
 * each tagged with the date its data runs to. A daily published on the
 * 4th covers the 3rd; JUL.zip published 2 Aug covers July. */
function srwrPlan(files) {
  const dailies = [];
  const months = [];
  for (const f of files || []) {
    const pub = parseUKDate(f.date);
    if (!pub || !f.name) continue;
    if (/^\d{2}\.zip$/i.test(f.name)) {
      dailies.push({ name: f.name, covers: minusOneDay(pub.y, pub.mo, pub.d) });
    } else if (/^[A-Z]{3}\.zip$/i.test(f.name)) {
      const mi = SRWR_MONTHS.indexOf(f.name.slice(0, 3).toUpperCase()) + 1;
      if (!mi) continue;
      const coveredYear = mi >= pub.mo ? pub.y - 1 : pub.y; // DEC.zip publishes in January
      months.push({ name: f.name, covers: lastDayOfMonth(coveredYear, mi) });
    }
    // yearly (YYYY.zip) and Historical archives: ignored by policy.
  }
  months.sort((a, b) => (a.covers < b.covers ? -1 : 1));
  dailies.sort((a, b) => (a.covers < b.covers ? -1 : 1));
  const plan = [...months.slice(-SRWR_MONTHS_BACK), ...dailies];
  return { plan, newestCovers: plan.length ? plan[plan.length - 1].covers : null };
}

/* British National Grid (OSGB36, EPSG:27700) -> WGS84 lat/lon. The
 * classic Ordnance Survey mathematics: inverse Transverse Mercator on
 * the Airy 1830 ellipsoid, then a Helmert datum shift. Accurate to a
 * few metres — ample for map dots. */
function osgbToWgs84(E, N) {
  const a = 6377563.396, b = 6356256.909, F0 = 0.9996012717;
  const lat0 = (49 * Math.PI) / 180, lon0 = (-2 * Math.PI) / 180;
  const N0 = -100000, E0 = 400000;
  const e2 = 1 - (b * b) / (a * a);
  const n = (a - b) / (a + b), n2 = n * n, n3 = n * n * n;

  let lat = lat0, M = 0;
  do {
    lat = (N - N0 - M) / (a * F0) + lat;
    const dl = lat - lat0, sl = lat + lat0;
    M = b * F0 * (
      (1 + n + 1.25 * n2 + 1.25 * n3) * dl
      - (3 * n + 3 * n2 + 2.625 * n3) * Math.sin(dl) * Math.cos(sl)
      + (1.875 * n2 + 1.875 * n3) * Math.sin(2 * dl) * Math.cos(2 * sl)
      - (35 / 24) * n3 * Math.sin(3 * dl) * Math.cos(3 * sl)
    );
  } while (N - N0 - M >= 0.00001);

  const sinLat = Math.sin(lat), cosLat = Math.cos(lat), tanLat = Math.tan(lat);
  const nu = (a * F0) / Math.sqrt(1 - e2 * sinLat * sinLat);
  const rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sinLat * sinLat, 1.5);
  const eta2 = nu / rho - 1;
  const t2 = tanLat * tanLat, t4 = t2 * t2, t6 = t4 * t2;
  const dE = E - E0, dE2 = dE * dE;

  const VII = tanLat / (2 * rho * nu);
  const VIII = (tanLat / (24 * rho * nu ** 3)) * (5 + 3 * t2 + eta2 - 9 * t2 * eta2);
  const IX = (tanLat / (720 * rho * nu ** 5)) * (61 + 90 * t2 + 45 * t4);
  const X = 1 / (cosLat * nu);
  const XI = (nu / rho + 2 * t2) / (6 * cosLat * nu ** 3);
  const XII = (5 + 28 * t2 + 24 * t4) / (120 * cosLat * nu ** 5);
  const XIIA = (61 + 662 * t2 + 1320 * t4 + 720 * t6) / (5040 * cosLat * nu ** 7);

  const phi = lat - VII * dE2 + VIII * dE2 * dE2 - IX * dE2 * dE2 * dE2;
  const lam = lon0 + X * dE - XI * dE * dE2 + XII * dE * dE2 * dE2 - XIIA * dE * dE2 * dE2 * dE2;

  // Helmert OSGB36 -> WGS84 via cartesian coordinates
  const toCart = (la, lo, ea, eb) => {
    const ee2 = 1 - (eb * eb) / (ea * ea);
    const v = ea / Math.sqrt(1 - ee2 * Math.sin(la) ** 2);
    return [v * Math.cos(la) * Math.cos(lo), v * Math.cos(la) * Math.sin(lo), v * (1 - ee2) * Math.sin(la)];
  };
  const [x1, y1, z1] = toCart(phi, lam, a, b);
  const tx = 446.448, ty = -125.157, tz = 542.06;
  const s = -20.4894e-6;
  const rx = (0.1502 / 3600) * (Math.PI / 180);
  const ry = (0.247 / 3600) * (Math.PI / 180);
  const rz = (0.8421 / 3600) * (Math.PI / 180);
  const x2 = tx + (1 + s) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + s) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + s) * z1;

  const wa = 6378137, wb = 6356752.3141;
  const we2 = 1 - (wb * wb) / (wa * wa);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let wlat = Math.atan2(z2, p * (1 - we2));
  for (let i = 0; i < 6; i++) {
    const v = wa / Math.sqrt(1 - we2 * Math.sin(wlat) ** 2);
    wlat = Math.atan2(z2 + we2 * v * Math.sin(wlat), p);
  }
  return { lat: (wlat * 180) / Math.PI, lng: (Math.atan2(y2, x2) * 180) / Math.PI };
}

// Centroid of a WKT geometry's grid references, as WGS84 (or null).
function geomCentroidWgs84(wkt) {
  if (!wkt) return null;
  const re = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
  let m, se = 0, sn = 0, k = 0;
  while ((m = re.exec(wkt)) !== null) { se += Number(m[1]); sn += Number(m[2]); k++; }
  if (!k) return null;
  const point = osgbToWgs84(se / k, sn / k);
  return { lat: Math.round(point.lat * 1e5) / 1e5, lng: Math.round(point.lng * 1e5) / 1e5 };
}

/* Download one archive. The file endpoint answers with a small JSON
 * envelope containing a short-lived signed Azure URL; we scan the
 * envelope for the first https:// string rather than assuming a field
 * name. If the endpoint ever returns a redirect or raw bytes instead,
 * both still work. */
async function srwrDownload(name, base = SRWR_FILE_URL) {
  const res = await fetch(base + name + "/", { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get("content-type") || "";
  if (/json/i.test(type)) {
    const body = await res.json();
    const url =
      (typeof body === "string" && /^https?:\/\//.test(body) && body) ||
      (body && Object.values(body).find((v) => typeof v === "string" && /^https?:\/\//.test(v)));
    if (!url) throw new Error("file endpoint returned JSON without a download URL");
    const blob = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (!blob.ok) throw new Error(`HTTP ${blob.status} from signed URL`);
    return Buffer.from(await blob.arrayBuffer());
  }
  return Buffer.from(await res.arrayBuffer());
}

async function loadRoadworks() {
  let cached = null;
  try { cached = JSON.parse(await readFile(SRWR_CACHE_FILE, "utf8")); } catch { /* no cache yet */ }
  if (cached && cached.schema !== SRWR_SCHEMA) {
    console.log("roadworks: cached state uses an older schema — refreshing");
    cached = null;
  }

  const fromCache = (state, note) => {
    if (note) console.log(`roadworks: ${note}`);
    return {
      ok: true, source: "srwr", dataDate: state.dataDate,
      count: state.count,
      activeCount: state.activeCount ?? state.count,
      plannedCount: state.plannedCount ?? 0,
      items: state.items
    };
  };

  let listing;
  try {
    const res = await fetch(SRWR_LIST_URL, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    listing = (await res.json()).files;
  } catch (error) {
    if (cached) return fromCache(cached, `register list unreachable (${error.message}) — reusing state to ${cached.dataDate}`);
    throw new Error(`SRWR file list unreachable and no cached state (${error.message})`);
  }

  const { plan, newestCovers } = srwrPlan(listing);
  if (!plan.length) {
    if (cached) return fromCache(cached, "register list held no usable files — reusing state");
    throw new Error("SRWR list held no usable files");
  }
  if (cached && cached.dataDate >= newestCovers) {
    return fromCache(cached, `cached state matches newest register publication (${cached.dataDate})`);
  }
  if (cached && cached.attemptedAt && Date.now() - Date.parse(cached.attemptedAt) < 3600000) {
    return fromCache(cached, `newer register data listed but last pull attempt was under an hour ago — reusing state to ${cached.dataDate}`);
  }

  // ---- heavy pull
  const activities = new Map();
  const orgs = new Map();
  const act = (id) => {
    let a = activities.get(id);
    if (!a) { a = { phases: {}, und: {} }; activities.set(id, a); }
    return a;
  };
  const onRow = (r) => {
    switch (r[1]) {
      case "001": { const a = act(r[2]); a.promoter = r[5]; a.latestPhase = r[11]; break; }
      case "004": { const a = act(r[2]); if (r[5]) a.street = r[5]; break; }
      case "007": { const a = act(r[2]); a.phases[r[7]] = { loc: r[6], cat: r[9], status: r[10], cancelled: r[11], geom: r[12] }; break; }
      case "008": { const a = act(r[2]); a.und[r[3]] = { tm: r[21], proposedStart: r[4], earliestProposed: r[12], estProposed: r[8], latestPossible: r[14], reasonable: r[16], inProgress: r[71] || "" }; break; }
      case "098": { orgs.set(String(r[3]).padStart(6, "0"), r[4]); break; }
    }
  };

  let newestLoaded = null;
  let loadedCount = 0;
  for (const f of plan) {
    try {
      const buf = await srwrDownload(f.name);
      const entries = unzipEntries(buf);
      const entry =
        entries.find((e) => /redacted/i.test(e.name) && /\.csv$/i.test(e.name)) ||
        entries.find((e) => /\.csv$/i.test(e.name));
      if (!entry) throw new Error("no CSV inside archive");
      const parser = new CSVParser(onRow);
      feedBuffer(entry.read(), parser);
      newestLoaded = f.covers;
      loadedCount++;
      console.log(`roadworks: ingested ${f.name} (${(buf.length / 1048576).toFixed(1)} MB zipped, data to ${f.covers})`);
    } catch (error) {
      console.warn(`roadworks: skipped ${f.name} — ${error.message}`);
    }
  }

  if (!loadedCount) {
    if (cached) {
      const kept = { ...cached, attemptedAt: new Date().toISOString() };
      try {
        await mkdir(path.dirname(SRWR_CACHE_FILE), { recursive: true });
        await writeFile(SRWR_CACHE_FILE, JSON.stringify(kept, null, 2) + "\n");
      } catch { /* cache write is best-effort */ }
      return fromCache(cached, "no register archives reachable — reusing previous state");
    }
    throw new Error("no SRWR archives could be fetched and no cached state exists");
  }

  const todayIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());

  const items = [];
  let activeCount = 0;
  let plannedCount = 0;
  for (const a of activities.values()) {
    const phaseNo = a.latestPhase && a.phases[a.latestPhase] ? a.latestPhase
      : Object.keys(a.phases).sort((x, y) => Number(y) - Number(x))[0];
    const ph = phaseNo ? a.phases[phaseNo] : null;
    if (!ph) continue;
    const status = ph.status === "05" ? "active" : ph.status === "04" ? "planned" : null; // 05 In Progress, 04 Proposed
    if (!status || ph.cancelled === "True") continue;
    // Coordinates are the promoter's own registered position — when they
    // exist, they decide. The text match only rescues records with no
    // usable geometry (otherwise "the Greenock–Largs road" plants dots
    // in Greenock and drags the map's bounds up the coast).
    const ll = geomCentroidWgs84(ph.geom);
    const inLargs = ll
      ? geomInBbox(ph.geom)
      : (LARGS_RE.test(ph.loc || "") || LARGS_RE.test(a.street || ""));
    if (!inLargs) continue;
    if (status === "active") activeCount++; else plannedCount++;
    const u = a.und[phaseNo] || {};
    items.push({
      status,
      what: SRWR_TM[u.tm] || SRWR_CATEGORY[ph.cat] || "Road works",
      where: tidyLocation(ph.loc || "", a.street || ""),
      street: cleanRegisterText(a.street || ""),
      until: firstDateOf(u.inProgress, u.estProposed, u.latestPossible, u.reasonable),
      from: firstDateOf(u.proposedStart, u.earliestProposed),
      promoter: orgs.get(String(a.promoter || "").replace(/\D/g, "").padStart(9, "0").slice(0, 6)) || "",
      lat: ll ? ll.lat : null,
      lng: ll ? ll.lng : null
    });
  }
  // Active works first (future end dates leading, overruns sinking),
  // then planned works by start date — so the tile's items[0] is always
  // the most relevant live work.
  const sortKey = (w) => w.status === "active"
    ? (w.until && w.until >= todayIso ? "A1" + w.until : w.until ? "A2" + w.until : "A3")
    : (w.from ? "B1" + w.from : "B3");
  items.sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1));

  const now = new Date().toISOString();
  const state = {
    schema: SRWR_SCHEMA,
    dataDate: newestLoaded,
    fetchedAt: now,
    attemptedAt: now,
    count: activeCount,
    activeCount,
    plannedCount,
    items: items.slice(0, 40)
  };
  await mkdir(path.dirname(SRWR_CACHE_FILE), { recursive: true });
  await writeFile(SRWR_CACHE_FILE, JSON.stringify(state, null, 2) + "\n");
  return { ok: true, source: "srwr", dataDate: state.dataDate, count: state.count, activeCount, plannedCount, items: state.items };
}

/* ---------------------------------------------------------------------
 * SRWR Disruptions Export — a second roadworks source.
 *
 * Same daily register, a different published extract: one complete
 * snapshot per day (~7 MB) rather than the monthly archive, carrying
 * traffic impact and affected bus services, which the main extract does
 * not hold. Selection is deliberately geometric only — verified against
 * a full national file as selecting exactly the same works as
 * loadRoadworks(), with no text fallback required.
 * ------------------------------------------------------------------ */

const SRWR_DISRUPT_LIST_URL = "https://downloads.srwr.scot/disruptions-export/api/v1/files";
const SRWR_DISRUPT_FILE_URL = "https://downloads.srwr.scot/disruptions-export/api/v1/file/";
const SRWR_DISRUPT_CACHE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".cache",
  "srwr-disruptions-state.json"
);
const SRWR_DISRUPT_SCHEMA = 9; // 9: routeText cuts typed grid coordinates and quietens words left in capitals (30 Nov 2026) // 8: routeText drops a bracketed town prefix and all trailing counties (27 Nov 2026) // 7: adds `ahead`, the look-ahead on the roads out of Largs (27 Nov 2026) // 6: adds the a760 list (10 Nov 2026)

/* ---- The Haylie Brae road (A760), Largs to the A737 at Roadhead ----
 * Locals ask "is the Haylie Brae road open?", and the Largs box above
 * stops at the edge of the town. Works on the road are picked by POSITION,
 * against the road's own line in scripts/a760-route.json, not by name:
 * checked against a national file on 10 Nov 2026, only six records said
 * "A760" and three of those were side roads or the A737, while through
 * Kilbirnie the road is Largs Road, Bridge Street, Bridgend and so on, and
 * works there never mention the number. "Haylie Brae" in the register
 * means the A78 junction in the town, so that name is no use either.
 *
 * A work is on the route when any of its points is within A760_NEAR_M of
 * the line. `share` is the fraction of its points that are: a work mostly
 * off the line (a side road shut at its junction, an event passing along
 * part of it) is still listed, with a note saying so, because a closed
 * junction matters to someone using the road -- but it must not read as
 * the road itself being closed.
 *
 * The Largs list and its counts are untouched; this is a second list. If
 * the route file is missing the list is simply absent. */
const A760_ROUTE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "a760-route.json");
const A760_NEAR_M = 12;
// A loose grid box round the whole road, so far-away points are skipped
// before any arithmetic (British National Grid metres).
const A760_BOX = { eMin: 220000, eMax: 238000, nMin: 654000, nMax: 660500 };
const A760_K = Math.cos((55.77 * Math.PI) / 180);

async function loadA760Segments() {
  try {
    const route = JSON.parse(await readFile(A760_ROUTE_FILE, "utf8"));
    const segs = [];
    for (const way of route.ways || []) {
      for (let i = 0; i < way.length - 1; i++) {
        segs.push([way[i][1] * 111320 * A760_K, way[i][0] * 110574, way[i + 1][1] * 111320 * A760_K, way[i + 1][0] * 110574]);
      }
    }
    return segs.length ? segs : null;
  } catch (error) {
    console.warn(`roadworks(a760): route file not usable (${error.message}) — the A760 list is skipped`);
    return null;
  }
}

// { near: any point within A760_NEAR_M of the line, share: fraction that are }
function a760Match(wkt, segs) {
  if (!wkt || !segs) return { near: false, share: 0 };
  const re = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
  let m, points = 0, on = 0;
  while ((m = re.exec(wkt)) !== null) {
    points++;
    const e = Number(m[1]), n = Number(m[2]);
    if (e < A760_BOX.eMin || e > A760_BOX.eMax || n < A760_BOX.nMin || n > A760_BOX.nMax) continue;
    const p = osgbToWgs84(e, n), px = p.lng * 111320 * A760_K, py = p.lat * 110574;
    for (const [ax, ay, bx, by] of segs) {
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
      if (Math.hypot(px - ax - t * dx, py - ay - t * dy) <= A760_NEAR_M) { on++; break; }
    }
  }
  return { near: on > 0, share: points ? on / points : 0 };
}

/* The disruptions export gives TrafficManagement as text, not a code, so
 * this maps its vocabulary onto the same phrases SRWR_TM already produces.
 * Keys are lowercased and matched on inclusion — the register is not
 * consistent about its parenthetical suffixes. */
const SRWR_DISRUPT_TM = [
  ["road closure", "Road closure"],
  ["contraflow", "Contraflow"],
  ["lane closure", "Lane closure"],
  ["portable traffic lights", "Temporary lights"],
  ["multi-way signals", "Temporary lights"],
  ["two-way signals", "Temporary lights"],
  ["traffic signal", "Temporary lights"],
  ["stop/go", "Stop/go boards"],
  ["give and take", "Give and take"],
  ["priority working", "Priority working"],
  ["convoy", "Convoy working"],
  ["road narrowing", "Road narrowing"],
  ["hard shoulder", "Hard shoulder closed"],
  ["slip road", "Slip road closed"],
  ["footway", "Footway works"],
  ["no obstruction", "No obstruction"],
];

/* A skip is not roadworks. Where the register classes an activity as a
 * Permission it also names what is occupying the street, in LicenceType —
 * so the page can say "Skip" rather than describing the skip's effect on
 * traffic as though someone were digging a hole. Keys are the register's
 * own strings, lowercased; the values are what a resident would call it. */
const SRWR_PERMIT_LABEL = {
  "skip": "Skip",
  "scaffolding": "Scaffolding",
  "street café": "Street café",
  "street cafe": "Street café",
  "hoarding": "Hoarding",
  "containers/cabins/storage": "Container or cabin",
  "crane/hoist/tower/cherry picker": "Crane or hoist",
  "street furniture": "Street furniture",
  "markets/stalls": "Market stalls",
  "materials": "Building materials",
  "tree/shrub consent": "Tree or shrub work",
  "bridge/beam/rail": "Bridge or beam lift",
  "general road occupation": "Street occupation",
};

/* ActivityStatus in this feed is words, not the 04/05 phase codes, and the
 * vocabulary is wider than the specification claims. Observed across a full
 * national file: Proposed, Advance Planning, In Progress, Recorded,
 * Commenced, Potential.
 *
 * "Potential" is speculative forward planning and must not reach the page —
 * the spec says it is excluded from this export and it demonstrably is not.
 * "Recorded" is retrospective (events, traffic orders logged after the
 * fact); it is carried as planned only when it has not yet started. */
const SRWR_DISRUPT_STATUS = {
  "in progress": "active",
  "commenced": "active",
  "proposed": "planned",
  "advance planning": "planned",
  "recorded": "planned",
  "potential": null,
};

/* Road Closure sits in the same column as High/Medium/Low but is a
 * different axis. Rank it above High so severity sorts sensibly. */
const SRWR_IMPACT_RANK = { "road closure": 4, high: 3, medium: 2, low: 1, none: 0 };

/* Bus services arrive as "MCGL 576.I", "STWS 585A KK", "SHUT 40.O" —
 * operator prefix, service, optional depot code, optional direction
 * suffix. Left raw, one Main Street row claims 23 services for what a
 * resident would call about ten. Reduce to the number on the front of
 * the bus, dedupe, and sort so 40 precedes 585 precedes X585. */
function tidyBusServices(raw) {
  const seen = new Set();
  for (const part of (raw || "").split(",")) {
    const tokens = part.trim().split(/\s+/);
    if (tokens.length < 2) continue;
    const service = tokens[1].replace(/\.(I|O)$/i, "").trim();
    if (service) seen.add(service);
  }
  return [...seen].sort((a, b) => {
    const na = parseInt(a.replace(/\D/g, ""), 10);
    const nb = parseInt(b.replace(/\D/g, ""), 10);
    if (na !== nb) return na - nb;
    return a.localeCompare(b);
  });
}

/* ---- COMING UP on the roads out of Largs (27 Nov 2026) ----
 *
 * Asked for after the A78 was shut overnight at Brueacre and the site had
 * said nothing in advance. Traffic Scotland's "future roadworks" feed was
 * looked at first and is not a look-ahead: on 19 November it held nothing
 * about works starting on the 21st. THIS register did: that job was filed
 * on 22 July, and by 9 November its description gave the nights of
 * lights, convoy and closure.
 *
 * WHICH ROWS. A trunk road is one whose road authority is Transport
 * Scotland, whoever is digging it up (BT and Scottish Water file works on
 * the A78 too). A trunk-road row is ours when its registered point lies in
 * one of the boxes below: the same boxes the Traffic Scotland notice uses,
 * with the A78 divided at Largs Main Street. The box round the Bullring
 * also holds the first of the A8, so a row that names the A8 and not the
 * A78 is left out. The Haylie Brae road is not a trunk road: its rows are
 * the ones already matched to the A760's own line, less those mostly off it.
 *
 * WHICH WORKS. Only arrangements that hold traffic up (AHEAD_TM), only
 * bookings not yet begun, starting within AHEAD_DAYS of the file's date.
 *
 * ONE ROW PER JOB. The same job is often filed once per street name and
 * once per status. Rows with the same arrangement, dates, promoter and
 * description are one row, which says how many places it was filed for.
 *
 * THE WORDS ARE THE REGISTER'S. routeText() expands its shorthand (TTLs,
 * NB, Rbt) and quietens capitals; it does not rewrite. Unlike
 * cleanRegisterText() it keeps the word "Largs", which matters out here.
 * Dates are turned into Largs dates: the register's are UTC. */
const AHEAD_DAYS = 92;
const AHEAD_TM = new Set([
  "Road closure", "Contraflow", "Lane closure", "Temporary lights",
  "Stop/go boards", "Give and take", "Priority working", "Convoy working",
]);
const AHEAD_GROUPS = [
  { key: "north", road: "A78", roads: "A78", label: "To Wemyss Bay, Greenock and Glasgow by the coast",
    box: { latMin: 55.796, latMax: 55.96, lonMin: -4.96, lonMax: -4.74 } },
  { key: "south", road: "A78", roads: "A78", label: "To Fairlie, West Kilbride and Ardrossan",
    box: { latMin: 55.63, latMax: 55.796, lonMin: -4.96, lonMax: -4.74 } },
  { key: "glasgow", road: "A737", roads: "A760 and A737", label: "To Kilbirnie and Glasgow by the Haylie Brae",
    box: { latMin: 55.69, latMax: 55.845, lonMin: -4.75, lonMax: -4.49 } },
];

function routeText(text, titleCase) {
  let t = String(text || "").replace(/[ \s]+/g, " ").trim()
    .replace(/^["'“‘-]+|["'”’]+$/g, "").trim();
  if (!t) return "";
  // Debris, not words: postcodes, and the depot prefix some trunk-road
  // rows carry before the road number ("Ayr - A78 ...", "Pais - A737 ...").
  t = t.replace(/\b[A-Z]{1,2}\d{1,2}[A-Z]?\s*\d[A-Z]{2}\b/gi, "").replace(/^[A-Za-z]{3,5}\s*-\s*(?=A\d)/, "")
    .replace(/^\(\s*[A-Za-z .'-]{3,30}\)\s*[-:,]?\s*/, "").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 4; i++) t = t.replace(/[,\s]+(Inverclyde|North Ayrshire|Renfrewshire|Scotland|United Kingdom|UK)[,\s]*$/i, "").trim();
  // Seen live, 30 Nov 2026: "... , United Kingdom START POINT 219838 , 648401
  // END POINT 219833 , 648486". Typed grid coordinates say nothing to a
  // reader; nor do the county and country stranded in front of them.
  t = t.replace(/\s*\bSTART POINT\b[\s\S]*$/i, "").replace(/(?:,\s*)+$/, "").trim();
  for (let i = 0; i < 4; i++) t = t.replace(/[,\s]+(Inverclyde|North Ayrshire|Renfrewshire|Scotland|United Kingdom|UK)[,\s]*$/i, "").trim();
  // "Outside Garthland Lodge TO ... Nature Centre LOCHWINNOCH": single words
  // left in capitals in an otherwise quiet place name.
  // Only in a mostly lower-case name: a name wholly in capitals is quietened as a whole, below.
  const caps0 = t.replace(/[^A-Z]/g, "").length, letters0 = t.replace(/[^A-Za-z]/g, "").length;
  if (titleCase && !(letters0 > 6 && caps0 / letters0 > 0.6)) {
    t = t.replace(/\b(TO|OF|AT|AND|FROM|WITH|ON|THE|IN)\b/g, (w, p, off) => (off === 0 ? w : w.toLowerCase()))
      .replace(/\b[A-Z]{5,}\b/g, (w) => w[0] + w.slice(1).toLowerCase());
  }
  if (!t) return "";
  const letters = t.replace(/[^A-Za-z]/g, "");
  const upper = letters.replace(/[^A-Z]/g, "");
  if (letters.length > 6 && upper.length / letters.length > 0.6) {
    t = t.toLowerCase();
    if (titleCase) {
      t = t.replace(/(^|[\s\-/(])([a-z])/g, (all, pre, ch) => pre + ch.toUpperCase())
        .replace(/\b(To|Of|At|And|From|With|Past|On|The|In|Up|Across)\b/g, (w, p, off) => (off === 0 ? w : w.toLowerCase()));
    }
    t = t.replace(/\b([abm])(\d{1,4})\b/gi, (all, a, n) => a.toUpperCase() + n);
  }
  t = t.replace(/\bTTL['’]?S?\b/gi, "temporary lights")
    .replace(/\bTM\b/g, "traffic management")
    .replace(/\bNB\s*(?:\/|&|and)\s*SB\b/gi, "northbound and southbound")
    .replace(/\bNB\b/g, "northbound").replace(/\bSB\b/g, "southbound")
    .replace(/\bRbt\b\.?/gi, "roundabout").replace(/\bJct\b\.?/gi, "junction")
    .replace(/\bJ\/W\b/gi, "junction with").replace(/\bO\/S\b/gi, "outside")
    .replace(/\bopp\b\.?/gi, "opposite").replace(/\b(A\d{1,4})t\b/g, "$1");
  t = t.replace(/\s+/g, " ").replace(/[\s,;.\-]+$/, "");
  if (t) t = t[0].toUpperCase() + t.slice(1);
  if (t.length > 170) {
    let cut = t.slice(0, 169);
    const sp = cut.lastIndexOf(" ");
    if (sp > 120) cut = cut.slice(0, sp);
    t = cut.replace(/[\s,;.]+$/, "") + "…";
  }
  return t;
}

function largsDateOf(...values) {
  for (const v of values) {
    const ms = Date.parse(v || "");
    if (Number.isNaN(ms)) continue;
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  }
  return "";
}

function buildAhead(rows, a760Latest, a760Share, covers) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(covers || "")) return null;
  const last = new Date(Date.parse(covers + "T12:00:00Z") + AHEAD_DAYS * 86400000).toISOString().slice(0, 10);
  const year = covers.slice(0, 4);

  // One row per activity, latest phase, as everywhere else in this file.
  const picked = new Map();
  const take = (group, road, r) => {
    const ref = (r.ActivityReference || r.LocalReference || "").trim();
    if (!ref) return;
    const prev = picked.get(ref);
    if (!prev || Number(r.PhaseNumber || 0) > Number(prev.r.PhaseNumber || 0)) picked.set(ref, { group, road, r });
  };
  for (const r of rows) {
    if (!/^transport scotland\b/i.test((r.RoadAuthorityName || "").trim())) continue;
    const lat = Number(r.Latitude), lon = Number(r.Longitude);
    if (!lat || !lon) continue;
    const text = `${r.Street || ""} ${r.Location || ""} ${r.Description || ""}`;
    for (const g of AHEAD_GROUPS) {
      if (lat < g.box.latMin || lat >= g.box.latMax || lon < g.box.lonMin || lon > g.box.lonMax) continue;
      if (g.road === "A78" && /\bA\s?8\b/i.test(text) && !/\bA\s?78\b/i.test(text)) break;
      take(g.key, g.road, r);
      break;
    }
  }
  if (a760Latest) {
    for (const [ref, r] of a760Latest) {
      if (((a760Share && a760Share.get(ref)) ?? 1) < 0.5) continue;
      if (!picked.has(ref)) picked.set(ref, { group: "glasgow", road: "A760", r });
    }
  }

  const merged = new Map();
  for (const { group, road, r } of picked.values()) {
    const statusWord = (r.ActivityStatus || "").trim().toLowerCase();
    if (SRWR_DISRUPT_STATUS[statusWord] !== "planned") continue;
    const tmText = (r.TrafficManagement || "").toLowerCase();
    const what = (SRWR_DISRUPT_TM.find(([needle]) => tmText.includes(needle)) || [])[1] || "";
    if (!AHEAD_TM.has(what)) continue;
    const from = largsDateOf(r.StartDateTimeUTC, r.EarliestStartDateTimeUTC);
    const until = largsDateOf(r.EndDateTimeUTC, r.LatestPossibleEndDateTimeUTC) || from;
    if (!from || from < covers || from > last) continue;

    const promoter = (r.WorksPromoterName || "").trim()
      .replace(/\s*[-–]\s*\S.*\bUnit\s+Op(?:erating)?\s+Company\s*$/i, "").trim();
    const text = routeText(r.Description, false);
    const street = routeText(r.Street, true);
    let where = routeText(r.Location, true);
    if (!where || where.toLowerCase() === text.toLowerCase()) where = street || where;
    else if (/^\d+[a-z]?$/i.test(where) && street) where = `${where} ${street}`;
    let title = where || road;
    if (!new RegExp("\\b" + road + "\\b", "i").test(title)) title = `${road}, ${title}`;
    // The gazetteer's town is only a safe label for an ordinary street: a
    // trunk-road section ("Greenock Road Largs to Shore Road Skelmorlie")
    // is filed under the town at one end of it.
    const town = (r.Town || "").trim();
    if (town && !/\bto\b/i.test(r.Street || "") && !title.toLowerCase().includes(town.toLowerCase())) title += `, ${town}`;

    const key = [group, what, from, until, promoter, (text || where).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()].join("|");
    const have = merged.get(key);
    if (have) {
      if (!have.places.includes(where)) have.places.push(where);
      if (!have.statuses.includes(statusWord)) have.statuses.push(statusWord);
      have.busRaw.push(r.PotentialBusServicesAffected || "");
      continue;
    }
    merged.set(key, {
      group, road, what, where, title, text, from, until, promoter,
      fromYear: from.slice(0, 4) !== year ? from.slice(0, 4) : "",
      untilYear: until.slice(0, 4) !== year ? until.slice(0, 4) : "",
      places: [where], statuses: [statusWord], busRaw: [r.PotentialBusServicesAffected || ""],
    });
  }

  const items = [...merged.values()].map((i) => {
    const { places, statuses, busRaw, ...keep } = i;
    return { ...keep, more: places.length - 1, status: statuses.sort().join(" and "), busText: tidyBusServices(busRaw.join(",")).join(", ") };
  });
  // Date order; on one date a closure first, then by place.
  items.sort((a, b) => a.from.localeCompare(b.from)
    || Number(b.what === "Road closure") - Number(a.what === "Road closure")
    || a.title.localeCompare(b.title));
  return {
    days: AHEAD_DAYS, from: covers, until: last,
    groups: AHEAD_GROUPS.map((g) => ({ key: g.key, label: g.label, roads: g.roads })),
    items: items.slice(0, 80),
  };
}

async function loadRoadworksDisruptions() {
  let cached = null;
  try { cached = JSON.parse(await readFile(SRWR_DISRUPT_CACHE_FILE, "utf8")); } catch { /* no cache yet */ }
  if (cached && cached.schema !== SRWR_DISRUPT_SCHEMA) {
    console.log("roadworks(disruptions): cached state uses an older schema — refreshing");
    cached = null;
  }

  const fromCache = (state, note) => {
    if (note) console.log(`roadworks(disruptions): ${note}`);
    return {
      ok: true, source: "srwr-disruptions", dataDate: state.dataDate,
      count: state.count, activeCount: state.activeCount, plannedCount: state.plannedCount,
      permitCount: state.permitCount || 0,
      items: state.items,
      a760: state.a760 || null,
      ahead: state.ahead || null
    };
  };

  /* Record that a pull was attempted, so a failing register does not mean
     a download every fifteen minutes. Best-effort: if the write fails the
     next build simply tries again. */
  const noteAttempt = async (state) => {
    try {
      await mkdir(path.dirname(SRWR_DISRUPT_CACHE_FILE), { recursive: true });
      await writeFile(
        SRWR_DISRUPT_CACHE_FILE,
        JSON.stringify({ ...state, attemptedAt: new Date().toISOString() }, null, 2) + "\n"
      );
    } catch { /* cache write is best-effort */ }
  };

  // ---- what is on offer. Seven dailies, newest first by name.
  let listing;
  try {
    const res = await fetch(SRWR_DISRUPT_LIST_URL, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    listing = (await res.json()).files || [];
  } catch (error) {
    if (cached) { await noteAttempt(cached); return fromCache(cached, `list unreachable (${error.message}) — reusing state to ${cached.dataDate}`); }
    throw new Error(`SRWR disruptions list unreachable and no cached state (${error.message})`);
  }

  const files = listing
    .filter((f) => /^SRWRDisruptionsExport\d{8}\.zip$/i.test(f.name || ""))
    .sort((a, b) => (a.name < b.name ? 1 : -1));
  if (!files.length) {
    if (cached) return fromCache(cached, "list held no usable files — reusing state");
    throw new Error("SRWR disruptions list held no usable files");
  }

  const newest = files[0];
  const covers = (newest.name.match(/(\d{4})(\d{2})(\d{2})/) || []).slice(1).join("-");

  // Only seven days are retained, so there is no backfill: if the cache is
  // older than the oldest file on offer we simply take the newest and move
  // on. Nothing is reconstructed from a gap.
  if (cached && cached.dataDate >= covers) {
    return fromCache(cached, `cached state matches newest publication (${cached.dataDate})`);
  }

  // Newer data is listed, but a recent attempt failed. The workflow runs
  // every fifteen minutes; without this a register outage would mean 96
  // failed downloads a day. Same guard loadRoadworks() already applies.
  if (cached && cached.attemptedAt && Date.now() - Date.parse(cached.attemptedAt) < 3600000) {
    return fromCache(cached, `newer data listed but the last attempt was under an hour ago — reusing state to ${cached.dataDate}`);
  }

  // ---- pull
  let rows = [];
  try {
    const buf = await srwrDownload(newest.name, SRWR_DISRUPT_FILE_URL);
    const entries = unzipEntries(buf);
    const entry = entries.find((e) => /CurrentActivities\.csv$/i.test(e.name));
    if (!entry) throw new Error("no CurrentActivities.csv inside archive");

    let header = null;
    const parser = new CSVParser((r) => {
      if (!header) { header = r.map((h) => h.trim()); return; }
      if (r.length < 2) return;
      const o = {};
      for (let i = 0; i < header.length; i++) o[header[i]] = r[i] ?? "";
      rows.push(o);
    });
    feedBuffer(entry.read(), parser);
    console.log(`roadworks(disruptions): ingested ${newest.name} (${(buf.length / 1048576).toFixed(1)} MB zipped, ${rows.length} activities, data to ${covers})`);
  } catch (error) {
    if (cached) { await noteAttempt(cached); return fromCache(cached, `pull failed (${error.message}) — reusing state to ${cached.dataDate}`); }
    throw new Error(`SRWR disruptions pull failed and no cached state (${error.message})`);
  }

  // ---- filter to Largs on the promoter's own registered geometry.
  //
  // Proven against a full national file: this selects exactly the same 63
  // rows as loadRoadworks()'s rule, with no text fallback needed — every
  // row in this feed carries geometry. Town is deliberately NOT used: it is
  // the gazetteer's attribution of the USRN, so works at Wemyss Bay come
  // through on a street called "Greenock Road Largs To Shore Road
  // Skelmorlie".
  let noGeometry = 0;
  const local = rows.filter((r) => {
    const wkt = r.GeometryFull || r.GeometryCentroid;
    if (!wkt) { noGeometry++; return false; }
    return geomInBbox(wkt);
  });
  if (noGeometry) {
    console.warn(`roadworks(disruptions): ${noGeometry} rows carried no geometry and were skipped`);
  }

  // ---- the Haylie Brae road: every row on the A760's own line, in the
  // town or out of it. Same one-row-per-activity rule as the Largs list.
  const a760Segs = await loadA760Segments();
  const routeLatest = new Map();
  const routeShare = new Map();
  if (a760Segs) {
    for (const r of rows) {
      const hit = a760Match(r.GeometryFull || r.GeometryCentroid, a760Segs);
      if (!hit.near) continue;
      const ref = (r.ActivityReference || r.LocalReference || "").trim();
      if (!ref) continue;
      const prev = routeLatest.get(ref);
      if (!prev || Number(r.PhaseNumber || 0) > Number(prev.PhaseNumber || 0)) { routeLatest.set(ref, r); routeShare.set(ref, hit.share); }
    }
  }

  // ---- one row per activity: latest phase wins, mirroring loadRoadworks().
  // Without this the page shows the A78 sea-wall scheme twice.
  const latest = new Map();
  for (const r of local) {
    const ref = (r.ActivityReference || r.LocalReference || "").trim();
    if (!ref) continue;
    const prev = latest.get(ref);
    if (!prev || Number(r.PhaseNumber || 0) > Number(prev.PhaseNumber || 0)) latest.set(ref, r);
  }

  // One builder for both lists, so a work reads the same in each.
  const buildItems = (list, shares) => {
  const items = [];
  let activeCount = 0;
  let plannedCount = 0;
  let permitCount = 0;
  // Dates are shown without a year. That is only safe while every date
  // falls in the register's own year, which a six-month horizon breaks.
  const registerYear = String(covers || "").slice(0, 4);

  for (const r of list) {
    const status = SRWR_DISRUPT_STATUS[(r.ActivityStatus || "").trim().toLowerCase()] ?? null;
    if (!status) continue;

    const tmText = (r.TrafficManagement || "").toLowerCase();
    const tmLabel = (SRWR_DISRUPT_TM.find(([needle]) => tmText.includes(needle)) || [])[1] || "";

    // Permissions are titled by the thing occupying the street, not by its
    // effect on traffic. An unrecognised licence type falls back to the
    // register's own catch-all rather than silently reading as roadworks.
    const licence = (r.LicenceType || "").trim().toLowerCase();
    const permit = /^permission$/i.test((r.Category || "").trim())
      ? (SRWR_PERMIT_LABEL[licence] || "Street occupation")
      : "";

    const what = permit || tmLabel || cleanRegisterText(r.Category || "") || "Road works";

    const impact = (r.TrafficImpact || "").trim();
    const buses = tidyBusServices(r.PotentialBusServicesAffected);
    // Phrased here rather than in the template, the same way `what` is.
    // Every service is listed, however many. A truncated list — "and 2
    // others" — leaves a reader wondering whether theirs is one of the two,
    // which is worse than saying nothing at all.
    const busText = buses.join(", ");

    const from = firstDateOf(r.StartDateTimeUTC, r.EarliestStartDateTimeUTC);
    const until = firstDateOf(r.EndDateTimeUTC, r.LatestPossibleEndDateTimeUTC);

    if (status === "active") activeCount++; else plannedCount++;
    if (permit) permitCount++;

    items.push({
      status,
      what,
      permit: Boolean(permit),
      // The title now names the object, so the traffic arrangement moves to
      // the meta line rather than being dropped. "No obstruction" is the
      // register saying the permit does not block the road — true, but
      // backwards as a phrase, so say it the way a reader would.
      arrangement: !permit ? ""
        : tmLabel === "No obstruction" ? "not blocking the road"
        : tmLabel.toLowerCase(),
      where: tidyLocation(r.Location || "", r.Street || ""),
      street: cleanRegisterText(r.Street || ""),
      from,
      until,
      // Set only when the date is in another year, so ordinary rows read
      // exactly as before and nothing gains a redundant "2026".
      fromYear: from && from.slice(0, 4) !== registerYear ? from.slice(0, 4) : "",
      untilYear: until && until.slice(0, 4) !== registerYear ? until.slice(0, 4) : "",
      // "Transport Scotland - SW Unit Op Company" is an internal operating
      // district. The part after the dash tells a resident nothing.
      promoter: (r.WorksPromoterName || "").trim()
        .replace(/\s*[-\u2013]\s*\S.*\bUnit\s+Op(?:erating)?\s+Company\s*$/i, "")
        .trim(),
      lat: Number(r.Latitude) || null,
      lng: Number(r.Longitude) || null,
      // The gazetteer's town for the street: wrong as a FILTER (see the
      // Largs rule above) but right as a label on the A760 list, where
      // "Kilbirnie" tells a reader which end of the road a work is at.
      town: (r.Town || "").trim(),
      // A760 list only: mostly off the road's line, so say so.
      offRoute: Boolean(shares) && (shares.get((r.ActivityReference || r.LocalReference || "").trim()) ?? 1) < 0.5,

      // new, and the reason for doing any of this
      impact,
      impactRank: SRWR_IMPACT_RANK[impact.toLowerCase()] ?? 0,
      buses,
      busText,
      busDepartures: Number(r.PotentialBusDeparturesAffectedCount) || 0,
    });
  }
  return { items, activeCount, plannedCount, permitCount };
  };
  const { items, activeCount, plannedCount, permitCount } = buildItems(latest.values(), null);
  const routeList = a760Segs ? buildItems(routeLatest.values(), routeShare) : null;
  // Never let the look-ahead cost the page its roadworks: on any error it is simply absent.
  let ahead = null;
  try { ahead = buildAhead(rows, a760Segs ? routeLatest : null, routeShare, covers); }
  catch (error) { console.warn(`roadworks(ahead): not built (${error.message})`); }

  const todayIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());

  // Same ordering contract as loadRoadworks — active first, overruns
  // sinking, then planned by start date — so items[0] is still the most
  // relevant live work and the tile needs no change.
  const sortKey = (w) => w.status === "active"
    ? (w.until && w.until >= todayIso ? "A1" + w.until : w.until ? "A2" + w.until : "A3")
    : (w.from ? "B1" + w.from : "B3");
  items.sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1));
  if (routeList) routeList.items.sort((x, y) => (sortKey(x) < sortKey(y) ? -1 : 1));

  const now = new Date().toISOString();
  const state = {
    schema: SRWR_DISRUPT_SCHEMA,
    dataDate: covers,
    fetchedAt: now,
    attemptedAt: now,
    count: activeCount,
    activeCount,
    plannedCount,
    permitCount,
    items: items.slice(0, 120),
    a760: routeList ? {
      activeCount: routeList.activeCount,
      plannedCount: routeList.plannedCount,
      items: routeList.items.slice(0, 60),
    } : null,
    ahead,
  };
  try {
    await mkdir(path.dirname(SRWR_DISRUPT_CACHE_FILE), { recursive: true });
    await writeFile(SRWR_DISRUPT_CACHE_FILE, JSON.stringify(state, null, 2) + "\n");
  } catch { /* cache write is best-effort */ }

  return {
    ok: true, source: "srwr-disruptions", dataDate: covers,
    count: activeCount, activeCount, plannedCount, permitCount, items: state.items,
    a760: state.a760,
    ahead: state.ahead
  };
}



/* ---------- buses ---------- */
/* McGill's timetables from their GTFS feed on the Passenger Open Data Hub
 * (OGL v3). GTFS is a zip of CSV tables that join like a small database:
 * stops, routes, trips (one journey), stop_times (every call of every
 * journey), and calendar + calendar_dates, which together say which
 * journeys run on a given date. Passenger models nearly everything as
 * calendar_dates exceptions (20,000 rows), so "runs today" is a real
 * computation and calendar.txt alone is wrong on any bank holiday.
 *
 * Fetch once a day, compute every build. The feed is 4 MB from a small
 * vendor and this workflow runs ~96 times a day, so the zip is pulled
 * only when the cached Largs SLICE is missing, stale (> BUSES_MAX_AGE_H)
 * or from an older schema. The slice keeps the 40 stops inside
 * BUSES_BOX, only the trips that call at them, and only their calendar
 * rows. Every build then derives yesterday/today/tomorrow from the slice
 * in milliseconds, so the page is always built for the right day.
 *
 * Service days, not calendar days: a 24:06 call belongs to the previous
 * day in GTFS. Each stop's list for date D is D's own calls plus the
 * after-midnight tail of D-1 (m >= 1440, shifted back by a day), so a
 * reader at 00:05 sees the 00:06 as "next" and a reader at 23:00 sees
 * it as "last". lastTo is per destination: the last bus that reaches
 * Glasgow leaves at 18:10 on a weekday, hours before the last bus.
 *
 * Timetable data only. No live positions (BODS carries none for Largs
 * — checked 1 Sep 2026), no cancellations. The page says so once.
 *
 * Stagecoach's 585 is NOT in this feed. It arrives as a second operator
 * from their TransXChange in a later pass; until then the page says
 * "McGill's services only" rather than presenting a partial list as
 * complete. Route labels below are ours — route_long_name is blank. */

// Feeds, in fetch order. Each is a Passenger Open Data Hub GTFS zip under
// the Open Government Licence v3.0. Stop IDs are NaPTAN codes (shared
// across feeds); trip, service and route IDs are only unique inside a
// feed, so the slice prefixes them with the operator key.
const BUSES_FEEDS = [
  { op: "mcgills", url: "https://data.discoverpassenger.com/operator/mcgills/dataset/current/download/gtfs" },
  // Shuttle Buses (the 40 town service, the 50) publish TransXChange only —
  // no GTFS — read by busesFetchTxcFeed(). OGL v3.
  { op: "shuttle", format: "txc", url: "https://data.discoverpassenger.com/operator/shuttlebuses/dataset/current/download/txc" },
];
const BUSES_UA = "largs.scot build (hello@largs.scot)";
const BUSES_SCHEMA = 4; // bump when the slice shape or filter changes: forces one fresh pull
const BUSES_MAX_AGE_H = 20;
const BUSES_CACHE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".cache",
  "buses-slice.json"
);
const BUSES_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "_data",
  "buses.json"
);
// Loose box round Largs: Routenburn and Brisbane Glen down to the
// Fairlie road, coast to hills. Same box as the September investigation.
const BUSES_BOX = { latMin: 55.74, latMax: 55.83, lonMin: -4.92, lonMax: -4.82 };
// Stops pinned to the top of the list: the corridor stop everyone means
// by "Main Street", then the 904's terminus. The rest sort by distance.
const BUSES_PINNED = ["61701147", "6170512"];
const BUSES_MAIN_STOP = "61701147";
const BUSES_OPERATORS = {
  mcgills: {
    name: "McGill's",
    credit: "McGill's Bus Service Ltd, via the Passenger Open Data Hub",
    licence: "Open Government Licence v3.0",
    url: "https://data.discoverpassenger.com/operator/mcgills",
    updates: "https://www.mcgillsbuses.co.uk/service-updates",
  },
  shuttle: {
    name: "Shuttle Buses",
    credit: "Shuttle Buses Ltd, via the Passenger Open Data Hub",
    licence: "Open Government Licence v3.0",
    url: "https://data.discoverpassenger.com/operator/shuttlebuses",
    updates: "https://www.shuttlebuses.co.uk/timetables",
    loaded: true,
  },
  stagecoach: {
    name: "Stagecoach",
    credit: "Stagecoach open data",
    licence: "Stagecoach open data terms",
    url: "https://www.stagecoachbus.com/open-data",
    updates: "https://www.stagecoachbus.com/service-updates",
    loaded: false,
    // What the page says while this operator is not loaded. Plain words,
    // ours: the template has no operator names in it.
    pending: "585 along the coast",
    pendingLong: "The 585 (Ardrossan – Largs – Greenock) runs from the same Main Street stops. Its timetable comes from Stagecoach's open data in a separate format and has not been added.",
    pendingRoutes: [{ n: "585", label: "Ardrossan – Largs – Greenock" }],
  },
};
// Ours, not the feed's. Correct these on the ground, not from memory.
const BUSES_ROUTE_LABELS = {
  "901": "Largs – Glasgow via Greenock",
  "906": "Largs – Glasgow via Greenock",
  "906X": "Largs – Glasgow express",
  "904": "Largs – Paisley",
  "576": "Largs – Greenock (evenings)",
  "578": "Largs – Greenock (evenings)",
  "40": "Largs town service",
  "50": "Largs – Kilwinning",
  "905": "Largs – Greenock shuttle (A78 repairs)",
};
const BUSES_VIEWS = [
  { key: "all", label: "All buses", path: "/buses/" },
  { key: "mcgills", label: "McGill's", path: "/buses/mcgills/" },
  { key: "shuttle", label: "Shuttle Buses", path: "/buses/shuttle/" },
  { key: "stagecoach", label: "Stagecoach", path: "/buses/stagecoach/" },
];

// One GTFS table → array of row objects. Uses the streaming CSVParser
// above so stop_times (tens of MB inflated) never becomes one string.
function busesTable(entries, name) {
  const entry = entries.find((e) => e.name === name || e.name.endsWith("/" + name));
  if (!entry) return [];
  let header = null;
  const rows = [];
  const parser = new CSVParser((cells) => {
    if (!header) { header = cells.map((h) => h.replace(/^\uFEFF/, "").trim()); return; }
    if (cells.length === 1 && cells[0] === "") return;
    const row = {};
    header.forEach((h, i) => { row[h] = cells[i] ?? ""; });
    rows.push(row);
  });
  feedBuffer(entry.read(), parser);
  return rows;
}

function busesIsoDay(offsetDays = 0) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
  if (!offsetDays) return today;
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
const BUSES_DOW = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
function busesDow(iso) { return BUSES_DOW[new Date(`${iso}T12:00:00Z`).getUTCDay()]; }
// "Wednesday 2 September" — the label a reader sees on the page.
function busesDayLabel(iso) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" })
    .format(new Date(`${iso}T12:00:00Z`));
}
function busesYmdLabel(ymd) {
  return ymd && ymd.length === 8 ? `${ymd.slice(6, 8)}/${ymd.slice(4, 6)}/${ymd.slice(0, 4)}` : "";
}

// One feed → the Largs slice of it, with every feed-local ID prefixed
// by the operator key so feeds can be merged without collisions.
async function busesFetchFeed(feed) {
  const res = await fetch(feed.url, {
    headers: { "User-Agent": BUSES_UA },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${feed.url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const entries = unzipEntries(buf);
  const ns = (id) => `${feed.op}:${id}`;

  const stops = busesTable(entries, "stops.txt")
    .map((s) => ({ id: s.stop_id, name: s.stop_name, lat: Number(s.stop_lat), lon: Number(s.stop_lon) }))
    .filter((s) => s.lat >= BUSES_BOX.latMin && s.lat <= BUSES_BOX.latMax &&
                   s.lon >= BUSES_BOX.lonMin && s.lon <= BUSES_BOX.lonMax);
  const stopIds = new Set(stops.map((s) => s.id));

  const tripsAll = busesTable(entries, "trips.txt");
  const routesAll = busesTable(entries, "routes.txt");

  // One pass over stop_times: keep Largs calls, and the last sequence
  // number of every trip so a terminating call can be told from a departure.
  const calls = [];
  const lastSeq = {};
  let header = null;
  const st = entries.find((e) => e.name === "stop_times.txt" || e.name.endsWith("/stop_times.txt"));
  if (!st) throw new Error(`stop_times.txt missing from ${feed.op} feed`);
  const parser = new CSVParser((cells) => {
    if (!header) { header = cells.map((h) => h.replace(/^\uFEFF/, "").trim()); return; }
    const row = {};
    header.forEach((h, i) => { row[h] = cells[i] ?? ""; });
    if (!row.trip_id) return;
    const seq = Number(row.stop_sequence);
    if (!(row.trip_id in lastSeq) || seq > lastSeq[row.trip_id]) lastSeq[row.trip_id] = seq;
    if (stopIds.has(row.stop_id)) {
      calls.push({ trip: ns(row.trip_id), stop: row.stop_id, seq, time: row.departure_time || row.arrival_time, pickup: row.pickup_type || "0" });
    }
  });
  feedBuffer(st.read(), parser);

  const largsTrips = new Set(calls.map((c) => c.trip));
  const trips = {};
  const serviceIds = new Set();
  const routeIds = new Set();
  for (const t of tripsAll) {
    const id = ns(t.trip_id);
    if (!largsTrips.has(id)) continue;
    trips[id] = { route: ns(t.route_id), service: ns(t.service_id), headsign: t.trip_headsign || "", last: lastSeq[t.trip_id], op: feed.op, ...(t.shape_id ? { shape: ns(t.shape_id) } : {}) };
    serviceIds.add(t.service_id);
    routeIds.add(t.route_id);
  }
  const routes = {};
  for (const r of routesAll) if (routeIds.has(r.route_id)) routes[ns(r.route_id)] = r.route_short_name || "?";

  // Road geometry (shapes.txt) for the kept trips: clipped to a padded box,
  // thinned to about 12 m between points, split where a shape leaves the box.
  const shapes = {};
  const shapeIds = new Set();
  for (const t of tripsAll) if (largsTrips.has(ns(t.trip_id)) && t.shape_id) shapeIds.add(t.shape_id);
  const sh = entries.find((e) => e.name === "shapes.txt" || e.name.endsWith("/shapes.txt"));
  if (sh && shapeIds.size) {
    const PAD_LAT = 0.02, PAD_LON = 0.035;
    const raw = {};
    let sHeader = null, ci = null;
    const sp = new CSVParser((cells) => {
      if (!sHeader) {
        sHeader = cells.map((x) => x.replace(/^\uFEFF/, "").trim());
        ci = { id: sHeader.indexOf("shape_id"), lat: sHeader.indexOf("shape_pt_lat"), lon: sHeader.indexOf("shape_pt_lon"), seq: sHeader.indexOf("shape_pt_sequence") };
        return;
      }
      const id = cells[ci.id];
      if (!shapeIds.has(id)) return;
      const lat = Number(cells[ci.lat]), lon = Number(cells[ci.lon]);
      if (lat < BUSES_BOX.latMin - PAD_LAT || lat > BUSES_BOX.latMax + PAD_LAT || lon < BUSES_BOX.lonMin - PAD_LON || lon > BUSES_BOX.lonMax + PAD_LON) return;
      (raw[id] ||= []).push({ seq: Number(cells[ci.seq]), lat, lon });
    });
    feedBuffer(sh.read(), sp);
    for (const [id, pts] of Object.entries(raw)) {
      pts.sort((a, b) => a.seq - b.seq);
      const segs = [];
      let seg = [], last = null;
      for (const pt of pts) {
        if (last) {
          const dKm = Math.hypot((pt.lat - last.lat) * 111, (pt.lon - last.lon) * 62);
          if (dKm > 0.4) { if (seg.length > 1) segs.push(seg); seg = []; last = null; }
          else if (dKm < 0.012) continue;
        }
        seg.push([Math.round(pt.lat * 1e5) / 1e5, Math.round(pt.lon * 1e5) / 1e5]);
        last = pt;
      }
      if (seg.length > 1) segs.push(seg);
      if (segs.length) shapes[ns(id)] = segs;
    }
    console.log(`buses: ${feed.op} shapes — ${Object.keys(shapes).length} of ${shapeIds.size} kept trips' shapes cross the Largs box`);
  }

  const calendar = busesTable(entries, "calendar.txt")
    .filter((r) => serviceIds.has(r.service_id))
    .map((r) => ({ ...r, service_id: ns(r.service_id) }));
  const calendarDates = busesTable(entries, "calendar_dates.txt")
    .filter((r) => serviceIds.has(r.service_id))
    .map((r) => ({ service_id: ns(r.service_id), date: r.date, exception_type: r.exception_type }));
  const feedStart = calendar.reduce((m, r) => (r.start_date < m ? r.start_date : m), "99999999");
  const feedEnd = calendar.reduce((m, r) => (r.end_date > m ? r.end_date : m), "00000000");

  console.log(`buses: ${feed.op} GTFS (${(buf.length / 1048576).toFixed(1)} MB) — ${stops.length} Largs stops, ${Object.keys(trips).length} trips calling, feed ${feedStart}–${feedEnd}`);
  return { op: feed.op, bytes: buf.length, start: feedStart, end: feedEnd, stops, trips, routes, calendar, calendarDates, calls, shapes };
}

/* ---- TransXChange -------------------------------------------------------
 * Shuttle Buses (the 40 town service, the 50) and Stagecoach publish
 * TransXChange (TXC), not GTFS. A TXC file is one service: a VehicleJourney
 * has a DepartureTime and points at a JourneyPattern; the pattern is a chain
 * of JourneyPatternSections, each a list of timing links "from stop A to
 * stop B takes PT3M, wait PT1M". Stop times are the running sum. Which days
 * a journey runs is an OperatingProfile (days of week, date ranges in or out
 * of operation, bank-holiday rules), on the journey or inherited from the
 * service. Stops are NaPTAN ATCO codes, usually without coordinates.
 *
 * busesFetchTxcFeed() turns a TXC zip into exactly the object
 * busesFetchFeed() returns for GTFS, so everything downstream is shared:
 * profiles become GTFS-style calendar rows plus calendar_dates exceptions,
 * journeys become trips, lines become routes, walked times become calls.
 * Rules refereed against bustimes.org on 2 September 2026: running-sum
 * times; a WaitTime on the To side of one link and on the From side of the
 * next both count; an empty VehicleJourneyTimingLink inherits, it does not
 * zero; a journey with VehicleJourneyRef borrows that journey's pattern;
 * `pass` calls are not calls; the last call is an arrival. Stop positions
 * come from the DfT NaPTAN API for ATCO area 617 (OGL v3) when the file has
 * none; bank-holiday dates from gov.uk's own list, Scotland division.
 */
const BUSES_NAPTAN_URL = "https://naptan.api.dft.gov.uk/v1/access-nodes?atcoAreaCodes=617&dataFormat=csv";
const BUSES_BANK_HOLIDAYS_URL = "https://www.gov.uk/bank-holidays.json";
// Special-day and bank-holiday exceptions are expanded only inside this
// window round today; the slice is refreshed daily, so that is enough.
const BUSES_EXCEPTION_DAYS_BACK = 7, BUSES_EXCEPTION_DAYS_AHEAD = 60;

// Minimal XML → tree, for TXC as the Passenger hub emits it: one default
// namespace, attributes only on `id`, no CDATA, no DOCTYPE. Refuses anything
// it does not understand rather than guessing.
function txcDecode(t) {
  return t.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (_, e) => {
    if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">";
    if (e === "quot") return '"'; if (e === "apos") return "'";
    return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  });
}
function txcParseXml(str) {
  if (/<!\[CDATA\[|<!DOCTYPE/i.test(str)) throw new Error("TXC: CDATA/DOCTYPE not supported");
  str = str.replace(/<!--[\s\S]*?-->/g, "");
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const re = /<([^>]+)>|([^<]+)/g;
  let m;
  while ((m = re.exec(str))) {
    if (m[2] !== undefined) {
      if (m[2].trim()) stack[stack.length - 1].text += txcDecode(m[2]);
      continue;
    }
    const tag = m[1];
    if (tag[0] === "?") continue;
    if (tag[0] === "!") throw new Error(`TXC: unsupported construct <${tag.slice(0, 24)}`);
    if (tag[0] === "/") {
      const name = tag.slice(1).trim().replace(/^[^:]+:/, "");
      const node = stack.pop();
      if (node.name !== name) throw new Error(`TXC: </${name}> closes <${node.name}>`);
      continue;
    }
    const selfClose = tag.endsWith("/");
    const body = selfClose ? tag.slice(0, -1) : tag;
    const sp = body.search(/\s/);
    const name = (sp < 0 ? body : body.slice(0, sp)).replace(/^[^:]+:/, "");
    const attrs = {};
    if (sp >= 0) for (const a of body.slice(sp).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = txcDecode(a[2] ?? a[3] ?? "");
    const node = { name, attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  if (stack.length !== 1) throw new Error("TXC: document ended with open elements");
  return root;
}
const txcChild = (n, name) => n && n.children.find((c) => c.name === name);
const txcChildren = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
function txcText(n, ...names) {
  let cur = n;
  for (const name of names) { cur = txcChild(cur, name); if (!cur) return ""; }
  return cur.text.trim();
}

// ISO 8601 duration (PT3M, PT30S, PT1H2M, PT0S) → seconds.
function txcSeconds(s) {
  if (!s) return 0;
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s);
  if (!m) throw new Error(`TXC: unparsed duration ${s}`);
  const [d, h, mi, se] = m.slice(1).map((x) => Number(x || 0));
  return ((d * 24 + h) * 60 + mi) * 60 + se;
}
const txcClockSeconds = (hms) => { const [h, m, s] = hms.split(":").map(Number); return h * 3600 + m * 60 + (s || 0); };
const txcHms = (sec) => `${String(Math.floor(sec / 3600)).padStart(2, "0")}:${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
const txcYmd = (iso) => iso.replaceAll("-", "");

// TXC day groups → GTFS calendar columns.
const TXC_DAYS = {
  Monday: ["monday"], Tuesday: ["tuesday"], Wednesday: ["wednesday"], Thursday: ["thursday"], Friday: ["friday"],
  Saturday: ["saturday"], Sunday: ["sunday"],
  MondayToFriday: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  MondayToSaturday: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  MondayToSunday: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
  Weekend: ["saturday", "sunday"],
  NotSaturday: ["monday", "tuesday", "wednesday", "thursday", "friday", "sunday"],
};
// TXC bank-holiday element names → gov.uk event titles (matched by prefix).
const TXC_BANK_HOLIDAYS = {
  NewYearsDay: ["New Year"], Jan2ndScotland: ["2nd January"], GoodFriday: ["Good Friday"],
  EasterMonday: ["Easter Monday"], MayDay: ["Early May"], SpringBank: ["Spring bank"],
  AugustBankHolidayScotland: ["Summer bank"], StAndrewsDay: ["St Andrew"],
  ChristmasDay: ["Christmas Day"], BoxingDay: ["Boxing Day"],
  Christmas: ["Christmas Day", "Boxing Day"],
  // Substitute-day forms: gov.uk titles these "… (substitute day)", so the same prefixes match.
  NewYearsDayHoliday: ["New Year"], Jan2ndScotlandHoliday: ["2nd January"], ChristmasDayHoliday: ["Christmas Day"],
  BoxingDayHoliday: ["Boxing Day"], StAndrewsDayHoliday: ["St Andrew"],
  // No Scottish date: a rule about it changes nothing here.
  LateSummerBankHolidayNotScotland: [],
  AllHolidaysExceptChristmas: ["New Year", "2nd January", "Good Friday", "Easter Monday", "Early May", "Spring bank", "Summer bank", "St Andrew"],
};

// OperatingProfile element → a plain description, or null when absent.
function txcProfile(el) {
  if (!el) return null;
  const prof = { days: new Set(), holidaysOnly: false, in: [], out: [], bankOp: [], bankNon: [] };
  const dow = txcChild(txcChild(el, "RegularDayType"), "DaysOfWeek");
  if (dow) for (const c of dow.children) {
    const cols = TXC_DAYS[c.name];
    if (!cols) throw new Error(`TXC: unknown day group ${c.name}`);
    cols.forEach((d) => prof.days.add(d));
  }
  if (txcChild(txcChild(el, "RegularDayType"), "HolidaysOnly")) prof.holidaysOnly = true;
  const special = txcChild(el, "SpecialDaysOperation");
  for (const [kind, key] of [["DaysOfOperation", "in"], ["DaysOfNonOperation", "out"]]) {
    for (const dr of txcChildren(txcChild(special, kind), "DateRange")) {
      const a = txcText(dr, "StartDate"), b = txcText(dr, "EndDate") || a;
      if (a) prof[key].push([a, b]);
    }
  }
  const bank = txcChild(el, "BankHolidayOperation");
  prof.bankOp = txcAllChildren(txcChild(bank, "DaysOfOperation")).map((c) => c.name);
  prof.bankNon = txcAllChildren(txcChild(bank, "DaysOfNonOperation")).map((c) => c.name);
  return prof;
}
function txcAllChildren(n) { return n ? n.children : []; }

// Signature for grouping journeys that run on identical days into one service.
function txcProfileKey(prof) {
  return JSON.stringify({ d: [...prof.days].sort(), h: prof.holidaysOnly, i: prof.in, o: prof.out, bo: prof.bankOp, bn: prof.bankNon });
}

async function busesFetchNaptan() {
  const res = await fetch(BUSES_NAPTAN_URL, { headers: { "User-Agent": BUSES_UA }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from NaPTAN`);
  const buf = Buffer.from(await res.arrayBuffer());
  const pos = {};
  let header = null, col = null;
  const parser = new CSVParser((cells) => {
    if (!header) {
      header = cells.map((h) => h.replace(/^\uFEFF/, "").trim());
      const find = (want) => header.findIndex((h) => h.toLowerCase() === want.toLowerCase());
      col = { id: find("ATCOCode"), name: find("CommonName"), lat: find("Latitude"), lon: find("Longitude"), e: find("Easting"), n: find("Northing"), status: find("Status") };
      for (const [k, v] of Object.entries(col)) if (v < 0 && k !== "status") throw new Error(`NaPTAN CSV: no ${k} column (header: ${header.slice(0, 12).join(",")}…)`);
      return;
    }
    // The API leaves Latitude/Longitude blank and gives OSGB grid references;
    // take lat/lon when present, otherwise convert Easting/Northing.
    const id = cells[col.id];
    let lat = Number(cells[col.lat]), lon = Number(cells[col.lon]);
    if (!lat || !lon) {
      const E = Number(cells[col.e]), N = Number(cells[col.n]);
      if (!E || !N) return;
      const pt = osgbToWgs84(E, N);
      lat = pt.lat; lon = pt.lng;
    }
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    pos[id] = { name: cells[col.name] || "", lat, lon, status: col.status >= 0 ? cells[col.status] : "" };
  });
  feedBuffer(buf, parser);
  console.log(`buses: NaPTAN area 617 — ${Object.keys(pos).length} stops with positions`);
  return pos;
}

async function busesFetchBankHolidays() {
  const res = await fetch(BUSES_BANK_HOLIDAYS_URL, { headers: { "User-Agent": BUSES_UA }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from gov.uk bank holidays`);
  const j = await res.json();
  const events = j && j.scotland && j.scotland.events;
  if (!Array.isArray(events) || !events.length) throw new Error("gov.uk bank holidays: no Scotland events");
  return events.map((e) => ({ title: e.title, date: txcYmd(e.date) }));
}

// A track (ordered lat/lon points) → segments inside a padded Largs box,
// thinned to about 12 m, split where the track leaves the box.
function busesTrackSegments(pts) {
  const PAD_LAT = 0.02, PAD_LON = 0.035;
  const segs = [];
  let seg = [], last = null;
  for (const pt of pts) {
    const inBox = pt.lat >= BUSES_BOX.latMin - PAD_LAT && pt.lat <= BUSES_BOX.latMax + PAD_LAT &&
                  pt.lon >= BUSES_BOX.lonMin - PAD_LON && pt.lon <= BUSES_BOX.lonMax + PAD_LON;
    if (!inBox) { if (seg.length > 1) segs.push(seg); seg = []; last = null; continue; }
    if (last) {
      const dKm = Math.hypot((pt.lat - last.lat) * 111, (pt.lon - last.lon) * 62);
      if (dKm > 0.4) { if (seg.length > 1) segs.push(seg); seg = []; last = null; }
      else if (dKm < 0.012) continue;
    }
    seg.push([Math.round(pt.lat * 1e5) / 1e5, Math.round(pt.lon * 1e5) / 1e5]);
    last = pt;
  }
  if (seg.length > 1) segs.push(seg);
  return segs;
}

// One TXC feed → the same Largs slice object busesFetchFeed() returns.
async function busesFetchTxcFeed(feed) {
  const res = await fetch(feed.url, { headers: { "User-Agent": BUSES_UA }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${feed.url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const entries = unzipEntries(buf).filter((e) => /\.xml$/i.test(e.name));
  if (!entries.length) throw new Error(`${feed.op}: no XML in TXC zip`);
  const [naptan, bankHolidays] = await Promise.all([busesFetchNaptan(), busesFetchBankHolidays()]);
  const ns = (id) => `${feed.op}:${id}`;

  const today = new Date();
  const winStart = txcYmd(new Date(today.getTime() - BUSES_EXCEPTION_DAYS_BACK * 86400000).toISOString().slice(0, 10));
  const winEnd = txcYmd(new Date(today.getTime() + BUSES_EXCEPTION_DAYS_AHEAD * 86400000).toISOString().slice(0, 10));
  const eachDay = (a, b, fn) => {
    const lo = a > winStart ? a : winStart, hi = b < winEnd ? b : winEnd;
    for (let d = lo; d <= hi;) {
      fn(d);
      const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + 86400000);
      d = txcYmd(t.toISOString().slice(0, 10));
    }
  };

  const stopInfo = {};       // atco → { name, lat, lon }
  const trips = {}, routes = {}, calendar = [], calendarDates = [], calls = [], shapes = {};
  let feedStart = "99999999", feedEnd = "00000000", journeysTotal = 0, journeysNoProfile = 0;
  const unknownBank = new Set();

  for (const entry of entries) {
    const doc = txcChild(txcParseXml(entry.read().toString("utf8")), "TransXChange");
    if (!doc) throw new Error(`${feed.op}: ${entry.name} is not a TransXChange document`);

    for (const sp of txcChildren(txcChild(doc, "StopPoints"), "AnnotatedStopPointRef")) {
      const id = txcText(sp, "StopPointRef");
      const lat = Number(txcText(sp, "Location", "Latitude")), lon = Number(txcText(sp, "Location", "Longitude"));
      if (id && !stopInfo[id]) stopInfo[id] = { name: txcText(sp, "CommonName"), lat: lat || null, lon: lon || null };
    }
    for (const sp of txcChildren(txcChild(doc, "StopPoints"), "StopPoint")) {
      const id = txcText(sp, "AtcoCode");
      if (id && !stopInfo[id]) stopInfo[id] = { name: txcText(sp, "Descriptor", "CommonName"), lat: null, lon: null };
    }

    // Road geometry: RouteLink/Track as OS grid points (or lat/lon when given).
    const tracks = {};
    for (const rs of txcChildren(txcChild(doc, "RouteSections"), "RouteSection")) {
      for (const rl of txcChildren(rs, "RouteLink")) {
        const pts = [];
        for (const loc of txcChildren(txcChild(txcChild(rl, "Track"), "Mapping"), "Location")) {
          const tr = txcChild(loc, "Translation") || loc;
          const lat = Number(txcText(tr, "Latitude")), lon = Number(txcText(tr, "Longitude"));
          if (lat && lon) { pts.push({ lat, lon }); continue; }
          const E = Number(txcText(tr, "Easting")), N = Number(txcText(tr, "Northing"));
          if (E && N) { const w = osgbToWgs84(E, N); pts.push({ lat: w.lat, lon: w.lng }); }
        }
        if (pts.length) tracks[rl.attrs.id] = pts;
      }
    }

    const sections = {};
    for (const sec of txcChildren(txcChild(doc, "JourneyPatternSections"), "JourneyPatternSection")) {
      sections[sec.attrs.id] = txcChildren(sec, "JourneyPatternTimingLink").map((l) => ({
        id: l.attrs.id, routeLink: txcText(l, "RouteLinkRef"),
        from: txcText(l, "From", "StopPointRef"), to: txcText(l, "To", "StopPointRef"),
        fromAct: txcText(l, "From", "Activity") || "pickUpAndSetDown", toAct: txcText(l, "To", "Activity") || "pickUpAndSetDown",
        fromWait: txcSeconds(txcText(l, "From", "WaitTime")), toWait: txcSeconds(txcText(l, "To", "WaitTime")),
        run: txcSeconds(txcText(l, "RunTime")),
      }));
    }

    const services = {}, patterns = {};
    for (const svc of txcChildren(txcChild(doc, "Services"), "Service")) {
      const code = txcText(svc, "ServiceCode");
      const lines = {};
      for (const ln of txcChildren(txcChild(svc, "Lines"), "Line")) lines[ln.attrs.id] = txcText(ln, "LineName");
      const period = [txcYmd(txcText(svc, "OperatingPeriod", "StartDate")), txcYmd(txcText(svc, "OperatingPeriod", "EndDate")) || "99991231"];
      services[code] = { lines, period, profile: txcProfile(txcChild(svc, "OperatingProfile")), destination: txcText(svc, "StandardService", "Destination") };
      for (const jp of txcChildren(txcChild(svc, "StandardService"), "JourneyPattern")) {
        patterns[jp.attrs.id] = { service: code, display: txcText(jp, "DestinationDisplay"), sections: txcChildren(jp, "JourneyPatternSectionRefs").map((r) => r.text.trim()) };
      }
      if (period[0] && period[0] < feedStart) feedStart = period[0];
      if (period[1] > feedEnd) feedEnd = period[1];
    }

    const journeys = [], byCode = {};
    for (const vj of txcChildren(txcChild(doc, "VehicleJourneys"), "VehicleJourney")) {
      const overrides = {};
      for (const tl of txcChildren(vj, "VehicleJourneyTimingLink")) {
        overrides[txcText(tl, "JourneyPatternTimingLinkRef")] = { run: txcText(tl, "RunTime"), fromWait: txcText(tl, "From", "WaitTime"), toWait: txcText(tl, "To", "WaitTime") };
      }
      const j = {
        code: txcText(vj, "VehicleJourneyCode"), service: txcText(vj, "ServiceRef"), line: txcText(vj, "LineRef"),
        pattern: txcText(vj, "JourneyPatternRef"), ref: txcText(vj, "VehicleJourneyRef"), dep: txcText(vj, "DepartureTime"),
        display: txcText(vj, "DestinationDisplay"), profile: txcProfile(txcChild(vj, "OperatingProfile")), overrides,
      };
      journeys.push(j); byCode[j.code] = j;
    }
    for (const j of journeys) if (!j.pattern && j.ref && byCode[j.ref]) j.pattern = byCode[j.ref].pattern;

    const serviceIds = {};   // profile key → synthetic service id (per TXC service)
    for (const j of journeys) {
      journeysTotal++;
      const svc = services[j.service];
      const pat = patterns[j.pattern];
      if (!svc || !pat) continue;
      const prof = j.profile || svc.profile;
      if (!prof) { journeysNoProfile++; continue; }

      // Service = one calendar row per distinct profile within this TXC service.
      const key = txcProfileKey(prof);
      let sid = serviceIds[key];
      if (!sid) {
        sid = ns(`${j.service}:p${Object.keys(serviceIds).length + 1}`);
        serviceIds[key] = sid;
        const row = { service_id: sid, start_date: svc.period[0], end_date: svc.period[1] };
        for (const d of ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]) row[d] = prof.days.has(d) && !prof.holidaysOnly ? "1" : "0";
        calendar.push(row);
        for (const [a, b] of prof.in) eachDay(a.replaceAll("-", ""), b.replaceAll("-", ""), (d) => calendarDates.push({ service_id: sid, date: d, exception_type: "1" }));
        for (const [a, b] of prof.out) eachDay(a.replaceAll("-", ""), b.replaceAll("-", ""), (d) => calendarDates.push({ service_id: sid, date: d, exception_type: "2" }));
        const bankDates = (names) => {
          const out = new Set();
          for (const n of names) {
            if (n === "AllBankHolidays") { bankHolidays.forEach((h) => out.add(h.date)); continue; }
            const prefixes = TXC_BANK_HOLIDAYS[n];
            if (!prefixes) { unknownBank.add(n); continue; }
            for (const h of bankHolidays) if (prefixes.some((pfx) => h.title.startsWith(pfx))) out.add(h.date);
          }
          return [...out].filter((d) => d >= winStart && d <= winEnd && d >= svc.period[0] && d <= svc.period[1]);
        };
        for (const d of bankDates(prof.bankNon)) calendarDates.push({ service_id: sid, date: d, exception_type: "2" });
        for (const d of bankDates(prof.bankOp)) calendarDates.push({ service_id: sid, date: d, exception_type: "1" });
      }

      // Walk the pattern: running-sum times, both wait sides counted.
      const links = pat.sections.flatMap((sref) => sections[sref] || []);
      if (!links.length) continue;
      const val = (l, k) => { const ov = j.overrides[l.id]; return ov && ov[k] ? txcSeconds(ov[k]) : l[k]; };
      let t = txcClockSeconds(j.dep);
      const walked = [{ stop: links[0].from, arr: t, dep: t, act: links[0].fromAct }];
      for (const l of links) {
        walked[walked.length - 1].dep += val(l, "fromWait");
        const arr = walked[walked.length - 1].dep + val(l, "run");
        walked.push({ stop: l.to, arr, dep: arr + val(l, "toWait"), act: l.toAct });
      }

      // The pattern's road: its links' tracks in order, once per pattern.
      const shapeId = ns(`jp:${j.service}:${j.pattern}`);
      if (!(shapeId in shapes)) {
        const pts = links.flatMap((l) => tracks[l.routeLink] || []);
        const segs = pts.length ? busesTrackSegments(pts) : [];
        shapes[shapeId] = segs.length ? segs : null;
      }
      const tripId = ns(`${j.service}:${j.code}`);
      const routeId = ns(j.line || Object.keys(svc.lines)[0] || j.service);
      routes[routeId] = svc.lines[j.line] || Object.values(svc.lines)[0] || "?";
      let last = -1;
      walked.forEach((c, i) => { if (c.act !== "pass") last = i; });
      trips[tripId] = { route: routeId, service: sid, headsign: j.display || pat.display || svc.destination || "", last, op: feed.op, ...(shapes[shapeId] ? { shape: shapeId } : {}) };
      walked.forEach((c, i) => {
        if (c.act === "pass") return;
        calls.push({ trip: tripId, stop: c.stop, seq: i, time: txcHms(i === last ? c.arr : c.dep), pickup: c.act === "setDown" ? "1" : "0" });
      });
    }
  }
  if (unknownBank.size) console.log(`buses: ${feed.op} — unknown bank-holiday elements ignored: ${[...unknownBank].join(", ")}`);
  if (journeysNoProfile) console.log(`buses: ${feed.op} — ${journeysNoProfile} journeys with no operating profile skipped`);

  // Positions: the file's own if it has them, otherwise NaPTAN; then the box.
  const unplaced = [];
  const stops = [];
  for (const [id, info] of Object.entries(stopInfo)) {
    let { lat, lon, name } = info;
    if (!(lat && lon) && naptan[id]) { lat = naptan[id].lat; lon = naptan[id].lon; name = name || naptan[id].name; }
    if (!(lat && lon)) { unplaced.push(id); continue; }
    if (lat >= BUSES_BOX.latMin && lat <= BUSES_BOX.latMax && lon >= BUSES_BOX.lonMin && lon <= BUSES_BOX.lonMax) stops.push({ id, name, lat, lon });
  }
  if (unplaced.length) console.log(`buses: ${feed.op} — ${unplaced.length} stops with no position (not in NaPTAN 617): ${unplaced.slice(0, 8).join(", ")}${unplaced.length > 8 ? "…" : ""}`);
  if (!stops.length) throw new Error(`${feed.op}: no stops placed inside the Largs box — NaPTAN or feed changed`);
  const stopIds = new Set(stops.map((s) => s.id));
  const largsCalls = calls.filter((c) => stopIds.has(c.stop));
  const largsTrips = new Set(largsCalls.map((c) => c.trip));
  for (const id of Object.keys(trips)) if (!largsTrips.has(id)) delete trips[id];
  const usedRoutes = new Set(Object.values(trips).map((t) => t.route));
  for (const id of Object.keys(routes)) if (!usedRoutes.has(id)) delete routes[id];

  console.log(`buses: ${feed.op} TXC (${(buf.length / 1048576).toFixed(1)} MB, ${entries.length} files) — ${stops.length} Largs stops, ${Object.keys(trips).length} of ${journeysTotal} journeys calling, feed ${feedStart}–${feedEnd}`);
  const usedShapes = new Set(Object.values(trips).map((t) => t.shape).filter(Boolean));
  for (const id of Object.keys(shapes)) if (!shapes[id] || !usedShapes.has(id)) delete shapes[id];
  console.log(`buses: ${feed.op} tracks — ${Object.keys(shapes).length} patterns with road geometry in the Largs box`);
  return { op: feed.op, bytes: buf.length, start: feedStart, end: feedEnd, stops, trips, routes, calendar, calendarDates, calls: largsCalls, shapes };
}

// All feeds → one slice. Stops merge by NaPTAN code (first feed's name
// wins); everything else is already namespaced, so it concatenates.
// All-or-nothing: if any feed fails the previous cached slice is kept.
async function busesFetchSlice() {
  const parts = [];
  for (const feed of BUSES_FEEDS) parts.push(await (feed.format === "txc" ? busesFetchTxcFeed(feed) : busesFetchFeed(feed)));

  const stopsById = {};
  for (const p of parts) for (const st of p.stops) if (!stopsById[st.id]) stopsById[st.id] = st;
  const stops = Object.values(stopsById);
  if (!stops.some((st) => st.id === BUSES_MAIN_STOP)) throw new Error("Main Street stop missing from feeds — box or feed changed");

  const trips = Object.assign({}, ...parts.map((p) => p.trips));
  const routes = Object.assign({}, ...parts.map((p) => p.routes));
  const calendar = parts.flatMap((p) => p.calendar);
  const calendarDates = parts.flatMap((p) => p.calendarDates);
  const calls = parts.flatMap((p) => p.calls);
  const shapes = Object.assign({}, ...parts.map((p) => p.shapes || {}));
  const feeds = Object.fromEntries(parts.map((p) => [p.op, { start: p.start, end: p.end, bytes: p.bytes }]));
  const feedStart = parts.reduce((m, p) => (p.start < m ? p.start : m), "99999999");
  const feedEnd = parts.reduce((m, p) => (p.end > m ? p.end : m), "00000000");
  const bytes = parts.reduce((n, p) => n + p.bytes, 0);

  const slice = {
    schema: BUSES_SCHEMA,
    fetchedAt: new Date().toISOString(),
    feed: { start: feedStart, end: feedEnd, bytes, feeds },
    stops, trips, routes, calendar, calendarDates, shapes,
    calls: calls.map((c) => [c.trip, c.stop, c.seq, c.time, c.pickup]),
  };
  try {
    await mkdir(path.dirname(BUSES_CACHE_FILE), { recursive: true });
    await writeFile(BUSES_CACHE_FILE, JSON.stringify(slice) + "\n");
  } catch { /* cache write is best-effort */ }
  console.log(`buses: merged ${parts.length} feeds — ${stops.length} Largs stops, ${Object.keys(trips).length} trips calling`);
  return slice;
}

function busesActiveServices(slice, iso) {
  const ymd = iso.replaceAll("-", "");
  const dow = busesDow(iso);
  const active = new Set();
  for (const r of slice.calendar) {
    if (r.start_date <= ymd && ymd <= r.end_date && r[dow] === "1") active.add(r.service_id);
  }
  let added = 0, removed = 0;
  for (const r of slice.calendarDates) {
    if (r.date !== ymd) continue;
    if (r.exception_type === "1") { active.add(r.service_id); added++; }
    else if (r.exception_type === "2") { active.delete(r.service_id); removed++; }
  }
  return { active, added, removed };
}

/* CHRISTMAS AND NEW YEAR (21 Dec 2026). The operators' data carries no
 * festive timetable, so on the dates in src/_data/christmas.json, and only
 * those, the day is built from the operators' own notices: an operator not
 * running, running another day's services, or finishing early. The rules and
 * their sources are explained in that file. No file, or a date it does not
 * name, and the feeds stand as they are. */
const BUSES_CHRISTMAS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "_data", "christmas.json");
async function busesChristmas() {
  try { return JSON.parse(await readFile(BUSES_CHRISTMAS_FILE, "utf8")).buses || null; }
  catch (error) {
    if (error.code !== "ENOENT") console.warn(`buses: christmas.json not used — ${error.message}`);
    return null;
  }
}
// -> { active: services running, trips: { tripId: "drop" | new destination } }
function busesPlan(slice, iso, xmas) {
  const { active } = busesActiveServices(slice, iso);
  const trips = {};
  const day = xmas && xmas.days && xmas.days[iso];
  if (!day) return { active, trips };
  for (const [op, rule] of Object.entries(day)) {
    const mine = (id) => id.startsWith(`${op}:`);
    if (rule.none || rule.like) {
      const ref = rule.like ? [...busesActiveServices(slice, xmas.normal[rule.like]).active].filter(mine) : [];
      if (rule.like && !ref.length) {
        console.warn(`buses: ${iso} — no ${op} services on ${xmas.normal[rule.like]} to copy; its own data kept`);
      } else {
        for (const id of [...active]) if (mine(id)) active.delete(id);
        for (const id of ref) active.add(id);
      }
    }
    if (rule.early) {
      const mins = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
      let changed = 0;
      for (const [trip, stop, , time] of slice.calls) {
        const t = slice.trips[trip];
        if (stop !== BUSES_MAIN_STOP || !t || t.op !== op || !active.has(t.service)) continue;
        const hit = (xmas.early[op] || []).find((e) => e.route === slice.routes[t.route] && e.to === t.headsign && mins(time) > mins(e.after));
        if (hit) { trips[trip] = hit.then; changed++; }
      }
      console.log(`buses: ${iso} — ${op} early finish, ${changed} journeys changed`);
    }
  }
  return { active, trips };
}

function busesClock(min) {
  const h = Math.floor(min / 60) % 24, m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// stopId -> sorted calls for one service day. m may exceed 1440.
// Headsigns that are just the town's name mean nothing inside the town;
// the trip's last stop is what the reader needs ("Largs" → "Largs Main St").
// Line colours on the map, from the site's palette: McGill's in the blue-greens,
// Shuttle Buses in the warm ones, Stagecoach in red-brown. Ours, not the feeds'.
const BUSES_ROUTE_STYLE = {
  "901": { colour: "#25655C" },   // teal
  "906": { colour: "#17333A" },   // slate
  "906X": { colour: "#3A7CA5" },  // blue (added)
  "904": { colour: "#7A5C9E" },   // plum (added)
  "576": { colour: "#6E9A8F" },   // grey-green
  "578": { colour: "#6E9A8F", dash: "10 7" },
  "40": { colour: "#C8891E" },    // amber, the town bus
  "50": { colour: "#2F7D4F" },    // green
  "585": { colour: "#8C4A3C" },   // red-brown, Stagecoach
  "905": { colour: "#B07A1F", dash: "10 7" }, // amber dashed: the A78-repairs shuttle, Nov 2026
};

// Each route's most-run patterns as lines for the map, from the operators'
// own road geometry (GTFS shapes, TXC tracks). No geometry, no line.
function busesRouteLines(slice) {
  const patterns = {};
  for (const t of Object.values(slice.trips)) {
    const name = slice.routes[t.route];
    if (!name || !t.shape || !slice.shapes || !slice.shapes[t.shape]) continue;
    const bucket = (patterns[name] ||= {});
    (bucket[t.shape] ||= { journeys: 0, segs: slice.shapes[t.shape] }).journeys++;
  }
  const out = {};
  for (const [name, bucket] of Object.entries(patterns)) {
    out[name] = Object.values(bucket).sort((a, b) => b.journeys - a.journeys).slice(0, 4);
  }
  return out;
}

const BUSES_TOWN = "Largs";
function busesDestinations(slice) {
  const stopName = {};
  for (const st of slice.stops) stopName[st.id] = st.name;
  const dest = {};
  for (const [trip, stop, seq] of slice.calls) {
    const t = slice.trips[trip];
    if (t && seq === t.last && stopName[stop]) dest[trip] = stopName[stop];
  }
  return (trip, headsign) => (headsign === BUSES_TOWN && dest[trip]) ? dest[trip] : headsign;
}

function busesDay(slice, iso, xmas) {
  const { active, trips: changes } = busesPlan(slice, iso, xmas);
  const destination = busesDestinations(slice);
  const byStop = {};
  for (const [trip, stop, seq, time, pickup] of slice.calls) {
    const t = slice.trips[trip];
    if (!t || !active.has(t.service) || changes[trip] === "drop") continue;
    const [hh, mm] = time.split(":").map(Number);
    const m = hh * 60 + mm;
    (byStop[stop] ||= []).push({
      m, t: busesClock(m),
      route: slice.routes[t.route] || "?",
      to: changes[trip] || destination(trip, t.headsign),
      op: t.op,
      term: seq === t.last,
      setdown: pickup === "1",
    });
  }
  for (const list of Object.values(byStop)) list.sort((a, b) => a.m - b.m || (a.route < b.route ? -1 : 1));
  return byStop;
}

async function loadBuses() {
  let slice = null;
  try { slice = JSON.parse(await readFile(BUSES_CACHE_FILE, "utf8")); } catch { /* no cache yet */ }
  if (slice && slice.schema !== BUSES_SCHEMA) {
    console.log("buses: cached slice uses an older schema — refreshing");
    slice = null;
  }
  const ageH = slice ? (Date.now() - Date.parse(slice.fetchedAt)) / 3600000 : Infinity;
  if (!slice || ageH > BUSES_MAX_AGE_H) {
    try {
      slice = await busesFetchSlice();
    } catch (error) {
      if (!slice) throw error;
      console.warn(`buses: keeping ${ageH.toFixed(0)}h-old slice — ${error.message}`);
    }
  }

  const yesterday = busesIsoDay(-1), today = busesIsoDay(0), tomorrow = busesIsoDay(1);
  const xmas = await busesChristmas();
  const dayY = busesDay(slice, yesterday, xmas);
  const dayT = busesDay(slice, today, xmas);
  const dayN = busesDay(slice, tomorrow, xmas);
  const ex = busesActiveServices(slice, today);

  const main = slice.stops.find((s) => s.id === BUSES_MAIN_STOP);
  const dist = (s) => Math.hypot((s.lat - main.lat) * 111, (s.lon - main.lon) * 62);
  const stops = slice.stops.map((s) => {
    const own = dayT[s.id] || [];
    const tail = (dayY[s.id] || []).filter((d) => d.m >= 1440).map((d) => ({ ...d, m: d.m - 1440 }));
    const deps = tail.concat(own);
    const tomorrowAll = dayN[s.id] || [];
    // First / lasts / first-tomorrow / towards, for one operator or for all.
    // A per-operator view must show its own, not everyone's: with only
    // McGill's loaded the difference was invisible.
    const summarise = (keep) => {
      const mine = deps.filter(keep), ownMine = own.filter(keep);
      const lastTo = {};
      for (const d of ownMine) if (!d.term) lastTo[d.to] = d.t;
      const first = tomorrowAll.filter(keep).find((d) => !d.term && d.m < 1440) || null;
      const heads = [...new Set(mine.filter((d) => !d.term).map((d) => d.to))].sort();
      // "First" is the morning's first bus, not last night's after-midnight
      // tail sitting at the top of the list.
      const firstLive = mine.find((d) => !d.term && d.m >= 180) || mine.find((d) => !d.term) || null;
      return {
        towards: heads,
        first: firstLive ? { t: firstLive.t, route: firstLive.route, to: firstLive.to } : null,
        lastTo,
        lastToList: Object.entries(lastTo).map(([to, t]) => ({ to, t })),
        firstTomorrow: first ? { t: first.t, route: first.route, to: first.to } : null,
      };
    };
    const all = summarise(() => true);
    const ops = [...new Set(deps.filter((d) => !d.term).map((d) => d.op))];
    const byOp = Object.fromEntries(ops.map((k) => [k, summarise((d) => d.op === k)]));
    return {
      id: s.id, name: s.name, lat: s.lat, lon: s.lon,
      pinned: BUSES_PINNED.indexOf(s.id),
      km: Number(dist(s).toFixed(2)),
      towards: all.towards,
      ops,
      first: all.first,
      deps: deps.map(({ m, t, route, to, op, term }) => ({ m, t, route, to, op, term })),
      lastTo: all.lastTo,
      lastToList: all.lastToList,
      firstTomorrow: all.firstTomorrow,
      byOp,
    };
  });
  stops.sort((a, b) => {
    const pa = a.pinned < 0 ? 99 : a.pinned, pb = b.pinned < 0 ? 99 : b.pinned;
    return pa - pb || a.km - b.km || (a.name < b.name ? -1 : 1);
  });
  for (const s of stops) delete s.pinned;

  const routeNames = [...new Set(Object.values(slice.routes))].sort();
  const routeOp = {};
  for (const [rid, name] of Object.entries(slice.routes)) routeOp[name] ||= rid.split(":")[0];
  const routeLines = busesRouteLines(slice);
  const departures = stops.reduce((n, s) => n + s.deps.filter((d) => !d.term).length, 0);

  return {
    ok: true,
    schema: BUSES_SCHEMA,
    generated: new Date().toISOString(),
    date: today,
    dow: busesDow(today),
    dateLabel: busesDayLabel(today),
    tomorrow: { date: tomorrow, dow: busesDow(tomorrow), label: busesDayLabel(tomorrow) },
    exceptions: { added: ex.added, removed: ex.removed },
    feed: { ...slice.feed, endLabel: busesYmdLabel(slice.feed.end), fetchedAt: slice.fetchedAt },
    operators: BUSES_OPERATORS,
    routes: routeNames.map((n) => ({
      n, label: BUSES_ROUTE_LABELS[n] || "", op: routeOp[n] || "mcgills",
      colour: (BUSES_ROUTE_STYLE[n] || {}).colour || "#5B6E6D",
      dash: (BUSES_ROUTE_STYLE[n] || {}).dash || "",
      lines: routeLines[n] || [],
      drawn: (routeLines[n] || []).length ? "road" : "",
    })),
    views: BUSES_VIEWS,
    departures,
    stops,
  };
}

/* ---------- Scottish Water overflows (Sea temp tile) ---------- */
/* Monitored sewer overflows (CSOs) around Largs, from Scottish Water's
 * public near-real-time API (3 Nov 2026): "open for public use", no key;
 * their two asks are to cite Scottish Water as the source and to cache
 * rather than hammer. The whole of Scotland arrives in one ~3 MB
 * response refreshed hourly, so a distillate is kept in .cache and the
 * API is only called again when that is over SW_MAX_AGE_MIN old (the
 * CI cache step carries .cache between builds, as it does for SRWR).
 * Reference: https://www.scottishwater.co.uk/Help-and-Resources/Open-Data/Overflow-Map-Data
 *
 * Wording rule, from their own disclaimer: an EDM monitor "indicates"
 * an overflow, it does not confirm one, and the map "should not be
 * considered as advice on water quality". So the tile says "indicated",
 * names the outfall and the time, links to their map as the
 * authoritative source, and never says safe or unsafe. Investment
 * priority is not carried: it is their planning, not a fact about today.
 *
 * Assets are picked by ASSET_ID, never by name, so a renamed outfall
 * cannot drop out silently (a missing id is logged). Status ids:
 * 13 overflowing now, 14 overflowed within 48 h, 15 nothing in 48 h,
 * 16 no data, with INTERNAL_OVERFLOW_STATUS_ID saying why (17 nothing
 * received in 48 h, 18 no valid data, 19 under maintenance, 20 not
 * real-time monitored, 21 device not active). Times are UTC with a Z. */
const SW_OVERFLOW_URL = "https://api.scottishwater.co.uk/overflow-event-monitoring/v1/near-real-time";
const SW_CACHE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".cache", "sw-overflows.json");
const SW_MAX_AGE_MIN = 50; // their data moves hourly; builds run every half hour
const SW_SCHEMA = 2; // bump when the distillate shape changes: forces a fresh pull
// The nine outfalls are fixed facts about the town, so they live here —
// name, receiving water and position — and the feed supplies only each
// one's state. The pins therefore never disappear: a monitor missing from
// the feed, or silent, is a hollow "no data" pin. Names and positions are
// Scottish Water's own (their SW_UNIQUE_MEASUREMENT_POINT_DESCRIPTION,
// minus "Largs, " and " CSO Event"), checked 3 Nov 2026, except Fort St
// Pier: their record puts it at 55.705°N, ten kilometres south in open
// water off Hunterston; Fort Street is beside the pier, so that one is
// ours and the card says so. Sea outfalls first, then the burns.
const SW_ASSETS = [
  { id: "CSO000230", name: "Fort St Pier", water: "Firth of Clyde", lat: 55.7948, lon: -4.8730,
    note: "Position is this site's: Scottish Water's record places this outfall 10 km south of the town, which is wrong." },
  { id: "CSO000231", name: "Gogo Street SPS No.4", water: "Firth of Clyde", lat: 55.791675, lon: -4.872448 },
  { id: "CSO000228", name: "Buchanan St SPS", water: "Firth of Clyde", lat: 55.803016, lon: -4.879508 },
  { id: "CSO006771", name: "Warrenpark Road", water: "Firth of Clyde", lat: 55.785606, lon: -4.8667367 },
  { id: "CSO000236", name: "Greenock Road No.8", water: "Firth of Clyde", lat: 55.798577, lon: -4.8694457 },
  { id: "CSO003390", name: "Gogo Street Syphon", water: "Gogo Water", lat: 55.791638, lon: -4.8702115 },
  { id: "CSO000240", name: "3 Irvine Rd/Gogo St Bridge", water: "Gogo Water", lat: 55.792489, lon: -4.8645302 },
  { id: "CSO000244", name: "2 New St/Waterside St", water: "Gogo Water", lat: 55.792796, lon: -4.8629572 },
  { id: "CSO000238", name: "59 Brisbane Road No.7", water: "Moor Burn", lat: 55.799115, lon: -4.8656554 },
];
const SW_NO_DATA_WHY = {
  17: "nothing received in 48 h", 18: "no valid data in 48 h", 19: "under maintenance",
  20: "not real-time monitored", 21: "device not active",
};

function swNum(v) {
  return v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v);
}
// "4235.00" minutes → "70 h 35 min"; "" → "".
function swDuration(v) {
  const m = swNum(v);
  if (m === null || m < 0) return "";
  const h = Math.floor(m / 60), r = Math.round(m % 60);
  return h ? `${h} h${r ? ` ${r} min` : ""}` : `${r} min`;
}
function londonDay(iso) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

// Recency, computed at build time (never cached, so it is right at every
// build): how long since each recent discharge ended, and about how many
// tides have turned since -- the dookers' own measure of a flushed bay.
// 12 h 25 min is the semi-diurnal tidal period. "fresh" = ended under 12 h
// ago, "older" = 12-48 h; both are inside Scottish Water's 48 h window.
// NOT a safety verdict: die-off depends on sun, season and where the tide
// carried it, so the numbers are given and the judgement is left.
const TIDE_HOURS = 12.42;
function swRecency(res) {
  const now = Date.now();
  for (const a of res.assets) {
    a.agoHours = null; a.agoText = ""; a.tidesAgo = null; a.tidesText = ""; a.recency = "";
    if (a.status === 14 && a.end) {
      const h = Math.max(0, (now - Date.parse(a.end)) / 3600000);
      a.agoHours = Math.round(h);
      a.agoText = h < 1 ? "under an hour ago" : `${Math.round(h)} h ago`;
      a.tidesAgo = Math.floor(h / TIDE_HOURS);
      a.tidesText = a.tidesAgo === 0 ? "this tide" : a.tidesAgo === 1 ? "about 1 tide ago" : `about ${a.tidesAgo} tides ago`;
      a.recency = h < 12 ? "fresh" : "older";
    } else if (a.status === 13 && a.start) {
      const h = Math.max(0, (now - Date.parse(a.start)) / 3600000);
      a.agoHours = Math.round(h);
      a.agoText = h < 1 ? "for under an hour" : `for ${Math.round(h)} h so far`;
      a.recency = "fresh";
    }
  }
  // Freshest first, so the one-line verdicts name the one that matters.
  res.active = res.assets.filter((a) => a.status === 13).sort((x, y) => Date.parse(y.start || 0) - Date.parse(x.start || 0));
  res.recent = res.assets.filter((a) => a.status === 14).sort((x, y) => Date.parse(y.end || 0) - Date.parse(x.end || 0));
  return res;
}

async function loadOverflows() {
  let cached = null;
  try { cached = JSON.parse(await readFile(SW_CACHE_FILE, "utf8")); } catch { /* no cache yet */ }
  if (cached && cached.ok && cached.schema === SW_SCHEMA && Date.now() - Date.parse(cached.checkedAt) < SW_MAX_AGE_MIN * 60000) {
    console.log(`overflows: reusing the distillate pulled at ${cached.checkedAt}`);
    return swRecency(cached);
  }
  const response = await fetch(SW_OVERFLOW_URL, {
    headers: { "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)", Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from Scottish Water`);
  const data = await response.json();
  const rows = Array.isArray(data.results) ? data.results : [];
  if (!rows.length) throw new Error("Scottish Water response has no results");
  const byId = new Map(rows.map((r) => [String(r.ASSET_ID).toUpperCase(), r]));
  const assets = [];
  let found = 0;
  for (const a of SW_ASSETS) {
    const r = byId.get(a.id);
    if (!r) {
      console.warn(`overflows: ${a.id} (${a.name}) is missing from the feed — shown as no data`);
      assets.push({ ...a, note: a.note || "", status: 16, why: "not in Scottish Water's feed today",
        start: null, end: null, endSameDay: false, durationMin: null, durationText: "",
        prevStart: null, prevEnd: null, prevDurationText: "", lastTransmitted: null });
      continue;
    }
    found++;
    const status = swNum(r.OVERFLOW_STATUS_ID) ?? 16;
    const start = r.OVERFLOW_START_DATETIME || null;
    const end = r.OVERFLOW_END_DATETIME || null;
    assets.push({
      ...a, note: a.note || "", status,
      why: status === 16 ? (SW_NO_DATA_WHY[swNum(r.INTERNAL_OVERFLOW_STATUS_ID)] || "no data") : "",
      start, end,
      endSameDay: !!(start && end && londonDay(start) === londonDay(end)),
      durationMin: swNum(r.OVERFLOW_DURATION_MIN),
      durationText: swDuration(r.OVERFLOW_DURATION_MIN),
      prevStart: r.OVERFLOW_START_DATETIME_PREVIOUS || null,
      prevEnd: r.OVERFLOW_END_DATETIME_PREVIOUS || null,
      prevDurationText: swDuration(r.OVERFLOW_DURATION_MIN_PREVIOUS),
      lastTransmitted: r.LAST_TRANSMITTED_DATETIME || null,
    });
  }
  if (!found) throw new Error("none of the Largs assets found in the feed");
  const updated = swNum(data.last_updated);
  const result = {
    ok: true, schema: SW_SCHEMA, source: "scottish-water",
    updated: updated ? new Date(updated).toISOString() : null,
    checkedAt: new Date().toISOString(),
    active: assets.filter((a) => a.status === 13),
    recent: assets.filter((a) => a.status === 14),
    noData: assets.filter((a) => a.status === 16).length,
    assets,
  };
  await mkdir(path.dirname(SW_CACHE_FILE), { recursive: true });
  await writeFile(SW_CACHE_FILE, JSON.stringify(result));
  return swRecency(result);
}

/* ---------- SEPA Floodline (flood notice, Dookers' board) ---------- */
/* SEPA's Floodline RSS is Scotland-wide, one <item> per live message,
 * with no coordinates and no area codes: the only handle is the text. So
 * this keeps every item whose text names the local coastal Flood Warning
 * area, "Largs", or the regional Flood Alert area, "Ayrshire and Arran"
 * (both confirmed against SEPA's published boundary names, 3 Nov 2026),
 * and grades each by SEPA's own words -- "Severe Flood Warning" over
 * "Flood Warning" over "Flood Alert". The feed was empty when this was
 * written (a quiet day everywhere), so the parser is deliberately loose:
 * title, description (HTML stripped), link, pubDate, whatever is there.
 * Set SEPA_FEED_FILE=path to read a local file instead of the live feed
 * -- for trying the notice out; CI never sets it.
 *
 * Freshness rule, as for the power-cut notice: a warning is shown on the
 * front page only when THIS build read the feed. On failure the previous
 * items are kept (the board can still list them) but ok is false, which
 * the notice template treats as "say nothing" -- a warning that may have
 * been lifted must not stand. The site adds only the time and the
 * Floodline number; the words are SEPA's. */
const SEPA_FEED_URL = "https://floodline.sepa.org.uk/feed/";
const SEPA_AREAS = [
  { re: /\bLargs\b/i, area: "Largs" },
  { re: /\bAyrshire\s*(?:and|&)\s*Arran\b/i, area: "Ayrshire and Arran" },
];

function xmlText(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  if (!m) return "";
  return m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ").trim();
}
function sepaSeverity(text) {
  if (/severe\s+flood\s+warning|danger\s+to\s+life/i.test(text)) return { severity: "severe", rank: 3, label: "Severe Flood Warning" };
  if (/flood\s+warning|flooding\s+is\s+expected/i.test(text)) return { severity: "warning", rank: 2, label: "Flood Warning" };
  if (/flood\s+alert|flooding\s+is\s+possible/i.test(text)) return { severity: "alert", rank: 1, label: "Flood Alert" };
  return { severity: "notice", rank: 0, label: "Floodline" };
}
// A message that lifts a warning ("No Warning", "no longer in force",
// "removed", "cancelled", "lifted") names the area too, and must never be
// shown as a live warning. Judged on the title; the body of a lifting
// message often still describes the flooding it is standing down.
function sepaLifted(title) {
  return /\bno\s+(?:longer\s+)?(?:flood\s+)?(?:warning|alert)s?\b|no\s+longer\s+in\s+force|removed|cancell?ed|lifted|stood\s+down/i.test(title);
}
function shorten(s, n = 220) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n).replace(/\s+\S*$/, "");
  return cut + "…";
}

async function loadFloods() {
  let xml;
  if (process.env.SEPA_FEED_FILE) {
    xml = await readFile(process.env.SEPA_FEED_FILE, "utf8");
    console.warn(`floods: reading ${process.env.SEPA_FEED_FILE} instead of the live feed (SEPA_FEED_FILE is set)`);
  } else {
    const response = await fetch(SEPA_FEED_URL, {
      headers: { "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)", Accept: "application/rss+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from SEPA Floodline`);
    xml = await response.text();
  }
  if (!/<rss\b|<feed\b/i.test(xml)) throw new Error("SEPA Floodline response is not a feed");
  const built = xmlText(xml, "lastBuildDate") || xmlText(xml, "pubDate");
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const items = blocks.map((b) => {
    const title = xmlText(b, "title"), text = xmlText(b, "description"), link = xmlText(b, "link");
    const pub = xmlText(b, "pubDate");
    const issued = pub && !Number.isNaN(Date.parse(pub)) ? new Date(Date.parse(pub)).toISOString() : null;
    const sev = sepaSeverity(`${title} ${text}`);
    const hit = SEPA_AREAS.find((a) => a.re.test(`${title} ${text}`));
    const lifted = sepaLifted(title);
    return { title, text, short: shorten(text), link, issued, area: hit ? hit.area : "", local: !!hit, lifted, ...sev };
  });
  for (const i of items) if (i.local && i.lifted) console.log(`floods: lifted — "${i.title}" (not shown)`);
  const largs = items.filter((i) => i.local && !i.lifted && i.rank > 0).sort((a, b) => b.rank - a.rank || Date.parse(b.issued || 0) - Date.parse(a.issued || 0));
  return {
    ok: true, source: "sepa-floodline",
    checkedAt: new Date().toISOString(),
    feedBuilt: built && !Number.isNaN(Date.parse(built)) ? new Date(Date.parse(built)).toISOString() : null,
    scotland: items.length,
    largs,
  };
}

/* ---------- Traffic Scotland: unplanned events on the trunk roads ----------
 * Accidents, closures and weather on the A78 and A737 as Traffic Scotland
 * reports them (DATEX II, approved 19 Nov 2026). The roadworks register
 * holds planned works only; this is the one source for "the road is shut
 * right now". Trunk roads only: the A760 (Haylie Brae, Lochwinnoch) is a
 * council road and never appears here.
 *
 * TERMS THAT SHAPE THIS CODE (Acceptable Use policy, read 19 Nov 2026):
 *  - the Client ID and Key are never written to a file or a log; they come
 *    from the environment, and without them this loader quietly stands down;
 *  - raw data is not passed on: only the few local items are kept, in
 *    .cache/trunk.json, never a copy of the feed;
 *  - a fetcher that disrupts their system is "abuse" and ends the supply
 *    at once: so ONE small Metadata.xml request per build, Content.xml only
 *    when its confirmedTime has moved, a timeout on both and no retries;
 *  - the notice carries their own sentence, a credit and a link.
 *
 * POSITION DECIDES. An event is ours when it names the road AND one of its
 * ends lies inside that road's box. The name alone would bring in the A78
 * at Irvine; the box alone would bring in the A8 through Greenock.
 *
 * Metadata.xml carries two times: confirmedTime (when Content.xml last
 * changed) and confirmationTime (a heartbeat, about every minute). A
 * heartbeat older than TS_HEARTBEAT_MIN means their publisher has stopped,
 * so the content cannot be trusted as current and nothing is shown. */
const TS_BASE = "https://datex2.trafficscotland.org/rest/2.3/publications/UnplannedEvents/";
const TS_CACHE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".cache", "trunk.json");
const TS_SCHEMA = 4; // 4: closures keep `dir`, and "all lanes closed" is a closure (17 Dec 2026) // 3: items keep `place`, the span named in the sentence // 2: items keep `lat`, the span of the event (20 Nov 2026) // bump when the kept shape or the filter changes: forces one fresh download
const TS_HEARTBEAT_MIN = 30;
const TS_ROADS = [
  // Ardrossan to Greenock (the Bullring roundabout is at 55.948, -4.757).
  { road: "A78", re: /\bA78\b/, lead: "", box: { latMin: 55.63, latMax: 55.96, lonMin: -4.96, lonMax: -4.74 } },
  // Dalry to Johnstone: where the Haylie Brae road ends up on the way to Glasgow.
  { road: "A737", re: /\bA737\b/, lead: "Glasgow road beyond Kilbirnie", box: { latMin: 55.69, latMax: 55.845, lonMin: -4.75, lonMax: -4.49 } },
];

/* WHERE THEY SAY IT IS (20 Nov 2026). An event's coordinates are only the
 * nearest named junctions either side: the Meigle to Routenburn closure is
 * recorded from the A760 junction to Skelmorlie, the whole of Largs
 * included. The sentence is the exact part. This table gives the latitude
 * of the places Traffic Scotland names on our two roads, so the places in
 * the first sentence can fix the spot. Latitudes are from Traffic
 * Scotland's own roadworks and travel-time records where they name the
 * place (19-20 Nov 2026); the few marked ~ are read from the map.
 * "Largs" is deliberately absent: it is a mile and a half of road, and an
 * event "at Largs" must not be pinned to one end of it.
 * ADD a name here when the build log says a sentence was not placed. */
const TS_PLACES = {
  A78: {
    "ardrossan": 55.655, "seamill": 55.690, "west kilbride": 55.712, "hunterston": 55.729,
    "fairlie": 55.756 /* ~ */, "kelburn": 55.767, "haylie": 55.784, "waterside": 55.793,
    "gallowgate": 55.795, "main street": 55.796, "routenburn": 55.815,
    "st fillans": 55.821, "st phillians": 55.821, "ashcraig": 55.841, "meigle": 55.848,
    "skelmorlie": 55.868, "wemyss bay": 55.876, "inverkip": 55.908 /* ~ */,
    "ibm": 55.926, "bullring": 55.948, "greenock": 55.945,
  },
  A737: {
    "dalry": 55.714, "beith": 55.750 /* ~ */, "roadhead": 55.785, "lochwinnoch": 55.790 /* ~ */,
    "howwood": 55.806, "kilbarchan": 55.830, "johnstone": 55.840, "linwood": 55.846,
    "st james": 55.859,
  },
};
/* The span named in the first sentence, or null when no place is known.
 * `reported` is the feed's own span: a named place far outside it means
 * the sentence was misread, and is discarded. */
function tsPlaceSpan(road, text, reported) {
  const table = TS_PLACES[road];
  if (!table) return null;
  const first = text.split(/\.\s/)[0].toLowerCase();
  const found = Object.keys(table).filter((name) => new RegExp(`\\b${name}\\b`).test(first)).map((name) => table[name]);
  if (!found.length) return null;
  const lo = Math.min(...found), hi = Math.max(...found);
  const span = hi - lo < 0.004 ? [lo - 0.002, hi + 0.002] : [lo, hi]; // one place: about 200 m either side
  if (span[1] < reported[0] - 0.02 || span[0] > reported[1] + 0.02) return null;
  return span;
}

function tsDecode(s) {
  return String(s || "").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}
function tsTag(block, tag) {
  // \b[^>]*: some tags carry attributes (groupOfLocations xsi:type="Linear").
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : "";
}

/* ONE DIRECTION (17 Dec 2026). "All lanes closed Southbound" on the A737
 * was shown as an incident, because only "is closed" / "are closed"
 * counted. It is a closure for anyone driving that way, so it counts now,
 * and a closure keeps the one direction its wording names so that the
 * badge, the answer and the Page post all say it. No direction is kept
 * when the wording names none, names more than one, or says "both
 * directions": then it is simply closed. The same reading of the words
 * as tsMarkClosed below. */
function tsDirection(text) {
  if (/\bboth\s+directions\b/i.test(text)) return "";
  const named = new Set((String(text).match(/\b(?:north|south|east|west)bound\b/gi) || []).map((w) => w.toLowerCase()));
  return named.size === 1 ? [...named][0] : "";
}

/* The whole feed in, the local events out. */
function tsParse(xml) {
  if (!/<payloadPublication\b/.test(xml)) throw new Error("Traffic Scotland response is not a DATEX publication");
  const blocks = xml.match(/<situation\b[\s\S]*?<\/situation>/g) || [];
  const items = [];
  for (const b of blocks) {
    // Only real events: the schema also allows tests and exercises.
    const status = tsTag(b, "informationStatus");
    if (status && status !== "real") continue;
    const commentBlock = tsTag(b, "generalPublicComment");
    const text = tsDecode((commentBlock.match(/<value\b[^>]*>([\s\S]*?)<\/value>/) || [])[1]);
    if (!text) continue;
    const where = tsTag(b, "groupOfLocations");
    const names = tsDecode((where.match(/<value\b[^>]*>[\s\S]*?<\/value>/g) || []).join(" ").replace(/<[^>]+>/g, " "));
    const points = [...where.matchAll(/<latitude>([-\d.]+)<\/latitude>\s*<longitude>([-\d.]+)<\/longitude>/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const hit = TS_ROADS.find((r) => r.re.test(`${names} ${text}`) &&
      points.some(([lat, lon]) => lat >= r.box.latMin && lat <= r.box.latMax && lon >= r.box.lonMin && lon <= r.box.lonMax));
    if (!hit) continue;
    const created = tsTag(b, "situationRecordCreationTime");
    // "All lanes closed": the road is shut that way. Not when the sentence
    // is about a slip road or the hard shoulder: the main road runs.
    const allLanes = /\ball\s+lanes\s+(?:are\s+)?(?:currently\s+)?closed\b/i.test(text) && !/\bslip\b|\bhard\s+shoulder\b/i.test(text);
    const closed = tsTag(b, "roadOrCarriagewayOrLaneManagementType") === "roadClosed" || /\b(?:is|are)\s+(?:currently\s+)?closed\b/i.test(text) || allLanes;
    items.push({
      id: (b.match(/<situationRecord\b[^>]*\bid="([^"]+)"/) || [])[1] || "",
      road: hit.road, lead: hit.lead, closed, dir: closed ? tsDirection(text) : "", text,
      // South and north ends of the event. Both roads run near enough
      // south to north that latitude places an event along them.
      lat: [Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[0]))],
      place: tsPlaceSpan(hit.road, text, [Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[0]))]),
      created: created && !Number.isNaN(Date.parse(created)) ? new Date(Date.parse(created)).toISOString() : null,
      end: tsTag(b, "overallEndTime") || null,
    });
  }
  return { scotland: blocks.length, items };
}

/* Kept items into what the template prints. Run on every build, including
 * one that reuses the cache, because "reported 14:05" becomes "since
 * 19 Nov" at midnight and an event with an end time can lapse unprompted. */
function tsDress(kept) {
  const day = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
  const now = new Date();
  const items = kept.items
    .filter((i) => !(i.end && Date.parse(i.end) < now.getTime()))
    .map((i) => {
      let whenLabel = "", whenValue = "";
      if (i.created) {
        const d = new Date(i.created);
        if (day(d) === day(now)) {
          whenLabel = "reported";
          whenValue = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
        } else {
          whenLabel = "since";
          whenValue = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "numeric", month: "short" }).format(d);
        }
      }
      return { id: i.id, road: i.road, lead: i.lead, closed: i.closed, dir: i.dir || "", lat: i.lat || null, place: i.place || null, badge: `${i.road} ${i.closed ? "closed" + (i.dir ? " " + i.dir : "") : "incident"}`, text: i.text, whenLabel, whenValue, created: i.created };
    })
    .sort((a, b) => Number(b.closed) - Number(a.closed) ||
      TS_ROADS.findIndex((r) => r.road === a.road) - TS_ROADS.findIndex((r) => r.road === b.road) ||
      Date.parse(b.created || 0) - Date.parse(a.created || 0));
  return { ok: true, source: "traffic-scotland", checkedAt: now.toISOString(), feedTime: kept.confirmedTime || null, scotland: kept.scotland, items };
}

async function loadTrunk() {
  if (process.env.TS_FEED_FILE) {
    console.warn(`trunk roads: reading ${process.env.TS_FEED_FILE} instead of the live feed (TS_FEED_FILE is set)`);
    return tsDress(tsParse(await readFile(process.env.TS_FEED_FILE, "utf8")));
  }
  const id = process.env.TS_CLIENT_ID, key = process.env.TS_CLIENT_KEY;
  if (!id || !key) {
    const e = new Error("no Traffic Scotland credentials in this environment");
    e.quiet = true;
    throw e;
  }
  const headers = {
    Authorization: "Basic " + Buffer.from(`${id}:${key}`).toString("base64"),
    "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)",
    Accept: "application/xml, text/xml",
  };
  const metaRes = await fetch(TS_BASE + "Metadata.xml", { headers, signal: AbortSignal.timeout(15000) });
  if (!metaRes.ok) throw new Error(`HTTP ${metaRes.status} from Traffic Scotland (metadata)`);
  const meta = await metaRes.text();
  const confirmedTime = (meta.match(/\bconfirmedTime="([^"]+)"/) || [])[1];
  const heartbeat = (meta.match(/\bconfirmationTime="([^"]+)"/) || [])[1];
  if (!confirmedTime || !heartbeat) throw new Error("Traffic Scotland metadata has no timestamps");
  const beatAgeMin = (Date.now() - Date.parse(heartbeat)) / 60000;
  if (!(beatAgeMin < TS_HEARTBEAT_MIN)) throw new Error(`Traffic Scotland's publisher last confirmed ${Math.round(beatAgeMin)} min ago`);

  let cached = null;
  try { cached = JSON.parse(await readFile(TS_CACHE_FILE, "utf8")); } catch { /* no cache yet */ }
  if (cached && cached.schema === TS_SCHEMA && cached.confirmedTime === confirmedTime && Array.isArray(cached.items)) {
    console.log(`trunk roads: unchanged since ${confirmedTime}, not downloaded again`);
    return tsDress(cached);
  }
  const res = await fetch(TS_BASE + "Content.xml", { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from Traffic Scotland (content)`);
  const kept = { schema: TS_SCHEMA, confirmedTime, ...tsParse(await res.text()) };
  try {
    await mkdir(path.dirname(TS_CACHE_FILE), { recursive: true });
    await writeFile(TS_CACHE_FILE, JSON.stringify(kept));
  } catch (error) {
    console.warn(`trunk roads: could not save the kept items — ${error.message}`);
  }
  return tsDress(kept);
}

/* ---------- Traffic Scotland: journey times ----------
 * The Travel Time Data publication gives, for each measured stretch of a
 * trunk road and every five minutes: the time to drive it now, the time
 * normally expected at this hour, and the time on an empty road. A journey
 * here is a chain of stretches added up. The stretch ids come from the
 * Travel Time Sites publication (read 19 Nov 2026); each chain was checked
 * end to end against the coordinates there.
 *
 * HONESTY RULES. A journey is shown only when EVERY stretch has a reading
 * no more than TS_TIMES_FRESH_MIN old; otherwise it is left out and named
 * in `missing`, so the page can say so. On 19 Nov 2026 the A78 stretch
 * Hunterston to the B781 (West Kilbride) had not reported since February
 * 2022 in either direction, so the Ardrossan pair is absent until
 * Traffic Scotland's detector comes back -- at which point it appears by
 * itself. The stated difference is between the two ROUNDED figures, so the
 * arithmetic a reader can do agrees with the words.
 *
 * "Usual" is Traffic Scotland's expected time for the hour. Long-running
 * works seem to be absorbed into it, so "slower than usual" means slower
 * than recent days, not slower than a clear road.
 *
 * Same terms as the incident loader above: credentials from the
 * environment only, ONE request per build (this publication changes every
 * five minutes, so there is nothing to gain from asking Metadata first),
 * and only the totals are kept -- never the feed. */
const TS_TIMES_URL = "https://datex2.trafficscotland.org/rest/2.3/publications/TravelTimeData/Content.xml";
const TS_TIMES_FRESH_MIN = 30;
const TS_JOURNEYS = [
  // A78 northbound: Largs (B7025) -> Wemyss Bay -> A770 -> A8 at Greenock.
  { id: "largs-greenock", pair: "Largs to Greenock", from: "Largs", to: "Greenock", sites: ["TT_100001532", "TT_100001534", "TT_100001536"] },
  { id: "greenock-largs", pair: "Largs to Greenock", from: "Greenock", to: "Largs", sites: ["TT_100001537", "TT_100001535", "TT_100001533"] },
  // A78 through Largs: the A760 junction at the foot of the Haylie Brae to
  // the B7025 junction on Main Street. About a mile; the queue through the
  // town on a busy day shows here. There is no measuring point between the
  // town centre and Wemyss Bay, so the north side of town has no figure.
  { id: "haylie-centre", pair: "Haylie Brae to the town centre", from: "Haylie Brae", to: "the town centre", sites: ["TT_100001530"] },
  { id: "centre-haylie", pair: "Haylie Brae to the town centre", from: "Town centre", to: "Haylie Brae", sites: ["TT_100001531"] },
  // A737 northbound: A760 junction (Roadhead) -> Howwood -> Kilbarchan -> Johnstone -> Linwood -> M8 J29.
  { id: "roadhead-m8", pair: "Roadhead Roundabout to the M8", from: "Roadhead Roundabout", to: "the M8", sites: ["TT_100000315", "TT_100000316", "TT_100000317", "TT_100000318", "TT_100000319"] },
  { id: "m8-roadhead", pair: "Roadhead Roundabout to the M8", from: "The M8", to: "Roadhead Roundabout", sites: ["TT_100000320", "TT_100000321", "TT_100000322", "TT_100000323", "TT_100000324"] },
  // A78 southbound: A760 junction (Haylie Brae) -> Hunterston -> B781 -> A738 West at Ardrossan.
  { id: "largs-ardrossan", pair: "Largs to Ardrossan", from: "Largs", to: "Ardrossan", sites: ["TT_100001529", "TT_100001527", "TT_100001525"] },
  { id: "ardrossan-largs", pair: "Largs to Ardrossan", from: "Ardrossan", to: "Largs", sites: ["TT_100001524", "TT_100001526", "TT_100001528"] },
];

/* WHERE EACH JOURNEY RUNS (20 Nov 2026): its road, the latitudes of its two
 * ends, and the direction Traffic Scotland would call it. Used only to
 * match a closure to the journeys it cuts. */
const TS_JOURNEY_ROUTE = {
  "largs-greenock":  { road: "A78",  lat: [55.7964, 55.9490], dir: "north" },
  "greenock-largs":  { road: "A78",  lat: [55.7964, 55.9490], dir: "south" },
  "haylie-centre":   { road: "A78",  lat: [55.7839, 55.7964], dir: "north" },
  "centre-haylie":   { road: "A78",  lat: [55.7839, 55.7964], dir: "south" },
  "roadhead-m8":     { road: "A737", lat: [55.7850, 55.8590], dir: "north" },
  "m8-roadhead":     { road: "A737", lat: [55.7850, 55.8590], dir: "south" },
  "largs-ardrossan": { road: "A78",  lat: [55.6550, 55.7839], dir: "south" },
  "ardrossan-largs": { road: "A78",  lat: [55.6550, 55.7839], dir: "north" },
};

/* A CLOSED ROAD HAS NO JOURNEY TIME. The travel-time publication does not
 * know about closures: on 20 Nov 2026, with the A78 shut between Meigle
 * and Routenburn, it still gave Largs to Greenock as 39 minutes, "about
 * usual" -- with no traffic on a stretch it seems to fall back on the
 * expected time. So the two feeds are checked against each other here. A
 * closure on the journey's road whose span overlaps the journey's marks it
 * closed; the template then shows "Closed" and no figure. A closure worded
 * as one direction only closes only the journeys running that way;
 * "both directions", or no direction given, closes both.
 * Runs only when THIS build read both feeds: if the incident feed failed
 * we do not know, and the figures stand as measured. */
function tsMarkClosed(journeys, trunk) {
  const marked = [];
  for (const j of journeys.items) {
    const route = TS_JOURNEY_ROUTE[j.id];
    if (!route) continue;
    const hit = trunk.items.find((t) => {
      if (!t.closed || t.road !== route.road || !t.lat) return false;
      // The closure must lie inside the journey, or share real length with
      // it. Traffic Scotland often places an event on a whole measured
      // link, whose end is exactly where the next journey starts: on
      // 20 Nov 2026 the Meigle closure, on the link that begins at Main
      // Street, was wrongly taken to close the run through the town.
      const TS_SHARED_MIN = 0.003; // degrees of latitude, about 330 m
      // The span named in their sentence when we could place it; failing
      // that, the reported span, which is only the junctions either side.
      const span = t.place || t.lat;
      const inside = span[0] >= route.lat[0] && span[1] <= route.lat[1];
      const shared = Math.min(span[1], route.lat[1]) - Math.max(span[0], route.lat[0]);
      if (!inside && !(shared > TS_SHARED_MIN)) return false;
      if (/both directions/i.test(t.text)) return true;
      const north = /\b(northbound|eastbound)\b/i.test(t.text), south = /\b(southbound|westbound)\b/i.test(t.text);
      if (north === south) return true; // neither or both named
      return route.dir === (north ? "north" : "south");
    });
    if (hit) {
      // Placed from their own words: say Closed. Not placed: the closure is
      // somewhere between two junctions and may or may not be on this
      // journey, so say only that, and show no figure either way.
      j.state = hit.place ? "closed" : "near";
      j.note = hit.place ? `${hit.road} closed on this route` : `${hit.road} closure reported near this route`;
      if (!hit.place) console.warn(`journey times: could not place "${hit.text}" — add its place names to TS_PLACES`);
      marked.push(`${j.from} to ${j.to}`);
    }
  }
  return marked;
}

function tsTimesParse(xml, live) {
  if (!/MeasuredDataPublication/.test(xml)) throw new Error("Traffic Scotland response is not a travel time publication");
  const published = Date.parse(tsTag(xml, "publicationTime"));
  if (!Number.isFinite(published)) throw new Error("Traffic Scotland travel times carry no publication time");
  // A local test file is judged against its own publication time.
  if (live && !((Date.now() - published) / 60000 < TS_TIMES_FRESH_MIN)) throw new Error(`Traffic Scotland travel times were published ${Math.round((Date.now() - published) / 60000)} min ago`);
  const reading = (site) => {
    const m = xml.match(new RegExp(`<siteMeasurements>\\s*<measurementSiteReference[^>]*\\bid="${site}"[\\s\\S]*?</siteMeasurements>`));
    if (!m) return null;
    const secs = (tag) => { const d = m[0].match(new RegExp(`<${tag}>\\s*<duration>([\\d.]+)</duration>`)); return d ? Number(d[1]) : NaN; };
    const at = Date.parse(tsTag(m[0], "measurementTimeDefault"));
    const r = { now: secs("travelTime"), usual: secs("normallyExpectedTravelTime"), clear: secs("freeFlowTravelTime"), at };
    if (![r.now, r.usual, r.clear, r.at].every(Number.isFinite) || r.now <= 0) return null;
    if ((published - r.at) / 60000 > TS_TIMES_FRESH_MIN) return null;
    return r;
  };
  const items = [], dropped = [];
  for (const j of TS_JOURNEYS) {
    const parts = j.sites.map(reading);
    if (parts.some((p) => !p)) { dropped.push(j); continue; }
    const sum = (k) => parts.reduce((a, p) => a + p[k], 0);
    const minutes = Math.max(1, Math.round(sum("now") / 60)), usual = Math.max(1, Math.round(sum("usual") / 60));
    const delta = minutes - usual;
    // "Slower" needs two whole minutes AND a twentieth of the journey, so a
    // long run is not flagged for a difference nobody would notice.
    const state = delta >= 2 && minutes >= usual * 1.05 ? "slow" : delta <= -2 ? "quick" : "usual";
    items.push({
      id: j.id, from: j.from, to: j.to, minutes, usual, clear: Math.max(1, Math.round(sum("clear") / 60)), state,
      note: state === "slow" ? `${delta} min slower than usual` : state === "quick" ? `${-delta} min quicker than usual` : "about usual",
      measuredAt: new Date(Math.min(...parts.map((p) => p.at))).toISOString(),
    });
  }
  // Both directions gone: name the pair once. One direction gone: name it.
  const missing = [];
  for (const j of dropped) {
    const both = dropped.filter((d) => d.pair === j.pair).length > 1;
    const label = both ? j.pair : `${j.from} to ${j.to}`;
    if (!missing.includes(label)) missing.push(label);
  }
  return {
    ok: true, source: "traffic-scotland", checkedAt: new Date().toISOString(),
    measuredAt: items.length ? items.map((i) => i.measuredAt).sort()[0] : null,
    items, missing,
  };
}

async function loadJourneys() {
  if (process.env.TS_TIMES_FILE) {
    console.warn(`journey times: reading ${process.env.TS_TIMES_FILE} instead of the live feed (TS_TIMES_FILE is set)`);
    return tsTimesParse(await readFile(process.env.TS_TIMES_FILE, "utf8"), false);
  }
  const id = process.env.TS_CLIENT_ID, key = process.env.TS_CLIENT_KEY;
  if (!id || !key) {
    const e = new Error("no Traffic Scotland credentials in this environment");
    e.quiet = true;
    throw e;
  }
  const res = await fetch(TS_TIMES_URL, {
    headers: {
      Authorization: "Basic " + Buffer.from(`${id}:${key}`).toString("base64"),
      "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)",
      Accept: "application/xml, text/xml",
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from Traffic Scotland (travel times)`);
  return tsTimesParse(await res.text(), true);
}

/* ---------- main ---------- */

// Start from the previous build's data so a failed source degrades to
// stale rather than blank.
let out = { fetchedAt: null, weather: { ok: false }, tides: { ok: false, events: [] }, roadworks: { ok: false, items: [] }, overflows: { ok: false }, floods: { ok: false, largs: [] } };
// "PREVIOUS" MUST MEAN THE LAST BUILD (15 Nov 2026). On the build server
// every run starts from a clean checkout, so the today.json on disk is the
// one committed to the repo months ago. Reading that as "the previous
// value" put August's weather on the front page, badged live, the first
// morning the weather fetch failed. The last good file is therefore kept
// in .cache/ (carried between runs by actions/cache) and read from there;
// the committed file is only the fallback for a first run or a laptop.
const LAST_GOOD_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".cache", "today-last.json");
let base = null;
try { base = JSON.parse(await readFile(LAST_GOOD_FILE, "utf8")); } catch { /* no cache yet */ }
if (!base) {
  try { base = JSON.parse(await readFile(DATA_FILE, "utf8")); }
  catch { console.warn("today.json missing or unreadable — starting fresh"); }
}
if (base) out = { ...out, ...base };

// A kept value is only honest while it is recent. Each source is stamped
// with `at` when it is fetched; on failure it survives only inside its
// limit, and anything older (or unstamped, like the committed sample) is
// replaced by ok:false so its tile shows a dash rather than a stale figure.
const KEEP_MINUTES = { weather: 90, tides: 180, overflows: 120, roadworks: 36 * 60 };
const EMPTY = { weather: { ok: false }, tides: { ok: false, events: [] }, roadworks: { ok: false, items: [] }, overflows: { ok: false } };
function stamp(key) { out[key] = { ...out[key], at: new Date().toISOString() }; }
function keepIfRecent(key, error) {
  const at = out[key] && out[key].at ? Date.parse(out[key].at) : NaN;
  const ageMin = Number.isFinite(at) ? (Date.now() - at) / 60000 : Infinity;
  if (ageMin <= KEEP_MINUTES[key]) {
    console.warn(`${key}: keeping the reading from ${Math.round(ageMin)} min ago — ${error.message}`);
  } else {
    out[key] = { ...EMPTY[key], failedAt: new Date().toISOString() };
    console.warn(`${key}: no recent reading to keep, showing none — ${error.message}`);
  }
}

let anySuccess = false;

try {
  // Tried twice: one refused request should not blank the tile.
  try { out.weather = await loadWeather(); }
  catch { await new Promise((r) => setTimeout(r, 3000)); out.weather = await loadWeather(); }
  stamp("weather");
  anySuccess = true;
  console.log(`weather: ${out.weather.tempC}°C, ${out.weather.description}`);
} catch (error) {
  keepIfRecent("weather", error);
}

try {
  out.tides = await loadTides();
  stamp("tides");
  anySuccess = true;
  const label = out.tides.source === "ukho" ? `UKHO station "${out.tides.station}"` : "ocean model";
  console.log(`tides: ${label} — next ${out.tides.events[0].type.toLowerCase()} at ${out.tides.events[0].time}`);
} catch (error) {
  keepIfRecent("tides", error);
}

try {
  out.roadworks = await loadRoadworksDisruptions();
  stamp("roadworks");
  anySuccess = true;
  console.log(`roadworks: ${out.roadworks.count} active, ${out.roadworks.plannedCount ?? 0} planned in Largs (register data to ${out.roadworks.dataDate})`);
  if (out.roadworks.a760) console.log(`roadworks: ${out.roadworks.a760.activeCount} active, ${out.roadworks.a760.plannedCount} planned on the A760 (Haylie Brae road)`);
  if (out.roadworks.ahead) console.log(`roadworks: ${out.roadworks.ahead.items.length} coming up on the roads out of Largs (to ${out.roadworks.ahead.until})`);
} catch (error) {
  keepIfRecent("roadworks", error);
}

try {
  out.overflows = await loadOverflows();
  stamp("overflows");
  anySuccess = true;
  const o = out.overflows;
  console.log(`overflows: ${o.active.length} overflowing, ${o.recent.length} in the last 48 h, ${o.noData} of ${o.assets.length} not reporting (Scottish Water ${o.updated})`);
} catch (error) {
  keepIfRecent("overflows", error);
}

try {
  out.floods = await loadFloods();
  anySuccess = true;
  const f = out.floods;
  console.log(`floods: ${f.largs.length} for Largs / Ayrshire & Arran, ${f.scotland} across Scotland (Floodline feed built ${f.feedBuilt})`);
} catch (error) {
  // Keep the items for the board, but not the ok: the notice must not
  // show a warning this build could not confirm is still in force.
  out.floods = { ...(out.floods || { largs: [] }), ok: false, failedAt: new Date().toISOString() };
  console.warn(`floods: feed not read — ${error.message}`);
}

try {
  out.trunk = await loadTrunk();
  anySuccess = true;
  console.log(`trunk roads: ${out.trunk.items.length} on the A78 / A737, ${out.trunk.scotland} across Scotland`);
} catch (error) {
  // No ok, no items: an incident this build could not confirm must not
  // stay on the front page. Quiet when there are simply no credentials.
  out.trunk = { ok: false, items: [], failedAt: new Date().toISOString() };
  (error.quiet ? console.log : console.warn)(`trunk roads: not read — ${error.message}`);
}

try {
  out.journeys = await loadJourneys();
  anySuccess = true;
  const j = out.journeys;
  console.log(`journey times: ${j.items.map((i) => `${i.from} to ${i.to} ${i.minutes} min`).join(", ") || "none"}${j.missing.length ? ` (not shown: ${j.missing.join(", ")})` : ""}`);
} catch (error) {
  // A journey time is only worth showing while it is current: no ok, no items.
  out.journeys = { ok: false, items: [], missing: [], failedAt: new Date().toISOString() };
  (error.quiet ? console.log : console.warn)(`journey times: not read — ${error.message}`);
}

if (out.trunk && out.trunk.ok && out.journeys && out.journeys.ok) {
  const shut = tsMarkClosed(out.journeys, out.trunk);
  if (shut.length) console.log(`journey times: shown as closed, not timed — ${shut.join(", ")}`);
}

/* Buses are a separate data file, not part of today.json: the page needs
 * every call at forty stops (~200 KB), which would swamp the board's data.
 * Same resilience rule — a failed fetch keeps the previous file — with one
 * extra: if there is no previous file at all, write an honest skeleton so
 * the templates that paginate over buses.json still build. */
try {
  const buses = await loadBuses();
  await writeFile(BUSES_FILE, JSON.stringify(buses) + "\n");
  const withdrawn = buses.exceptions.removed ? ` (${buses.exceptions.removed} services withdrawn today)` : "";
  console.log(`buses: ${buses.stops.length} stops, ${buses.departures} departures on ${buses.date}${withdrawn}`);
} catch (error) {
  console.warn(`buses: keeping previous buses.json — ${error.message}`);
  try {
    await readFile(BUSES_FILE, "utf8");
  } catch {
    await writeFile(BUSES_FILE, JSON.stringify({
      ok: false, schema: BUSES_SCHEMA, views: BUSES_VIEWS, operators: BUSES_OPERATORS, routes: [], stops: []
    }) + "\n");
    console.warn("buses: no previous buses.json — wrote an empty skeleton");
  }
}

if (anySuccess) out.fetchedAt = new Date().toISOString();

await writeFile(DATA_FILE, JSON.stringify(out, null, 2) + "\n");
try {
  await mkdir(path.dirname(LAST_GOOD_FILE), { recursive: true });
  await writeFile(LAST_GOOD_FILE, JSON.stringify(out));
} catch (error) {
  console.warn(`could not save the last good data — ${error.message}`);
}
console.log(anySuccess ? "today.json updated" : "no live data reachable — previous values kept");
