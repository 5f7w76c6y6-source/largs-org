#!/usr/bin/env node
/* Make src/_data/walks.json: the council's core paths around Largs, and the
 * coast cycle route, cut down from the Improvement Service's national files.
 *
 * Run by hand, a few times a year (the council last supplied its core paths
 * on 10 November 2026). Nothing here runs in the nightly build.
 *
 *   node scripts/make-walks.mjs
 *
 * INPUTS, both git-ignored, both GeoJSON in British National Grid:
 *   .cache/spatialhub/core-paths-largs.json   Core Paths - Scotland (the whole
 *       national file or any cut of it; this script does the cutting)
 *   .cache/spatialhub/cycling-largs.json      Cycling Network - Scotland
 *
 * To fetch them again: Spatial Hub (data.spatialhub.scot), each dataset's
 * GeoJSON download. The address carries the account's key, so it is never
 * written into this repo. Licence: Open Government Licence, "as long as you
 * acknowledge the source as coming from Improvement Service under OGL".
 *
 * WHAT IS KEPT
 *   - Core paths whose local_authority is North Ayrshire and which have any
 *     point inside BOX (Skelmorlie to Fairlie, and Cumbrae). Any point, not
 *     the midpoint: a path that leaves the box is kept whole.
 *   - From the cycling file, the council's lines inside the box, clipped to
 *     the map's extent.
 *
 * NAMES. The data file's own description is used wherever it gives one.
 * Where it gives a code and nothing else, the name is the one printed in
 * the path tables on the council's Core Paths Plan maps 8, 10, 12 and 13
 * (MAP_NAME below, read 7 Dec 2026). A path with a name in neither would
 * be shown by its code; at present every path has one. The two sources do not always agree where both
 * name a path (NC10, NC11, NC21, NC1, NC32); the data file wins as the
 * more recent. SURFACE is from the same map tables; a path the tables do
 * not list has none. Do not add a name or a surface from anywhere else
 * without saying on the page where it came from.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const CORE = ".cache/spatialhub/core-paths-largs.json";
const CYCLE = ".cache/spatialhub/cycling-largs.json";
const OUT = "src/_data/walks.json";
const BOX = [213500, 652500, 225000, 669500];      // E min, N min, E max, N max
const CLIP = [213000, 651500, 228000, 670500];     // cycle route is cut to this
const COUNCIL = "North Ayrshire";

const MAP_NAME = {
  NC120: "Skelmorlie", NC121: "Skelmorlie",
  NC45A: "Greeto Bridge", NC65: "Largs Promenade",          // map 10
  NC61: "Hunterston Peninsula Route to West Kilbride",
  NC64: "Fairlie Castle to Fairlie Burn Bridge",
  NC1a: "Millport Promenade", NC77: "Millport Promenade",
  NC41: "Farland Point", NC82: "Farland Point to Millport",
  NC74: "Bute Terrace to Caravan Park", NC86: "George Street",
};
const SURFACE = {
  NC10: "road", NC11: "track", NC12: "road", NC91: "road", NC120: "road", NC121: "track",
  NC1: "road", NC2: "road", NC21: "tarmac", NC33: "track", NC61: "aggregate",
  NC1a: "tarmac", NC41: "aggregate", NC44: "aggregate", NC74: "road", NC77: "tarmac",
  NC82: "road and tarmac", NC86: "road", NC31: "track and grass", NC32: "track and grass",
  NC64: "aggregate",
  NC15: "road", NC45A: "aggregate", NC65: "tarmac",         // map 10
};
const AREAS = ["Largs", "Skelmorlie", "Fairlie", "Great Cumbrae"];

function refuse(why) { console.log("REFUSED: " + why); console.log("Nothing was written."); process.exit(1); }
if (!existsSync(".git") || !existsSync("src/_data")) refuse("run this from the root of the largs-org repo.");
for (const f of [CORE, CYCLE]) if (!existsSync(f)) refuse(f + " is missing. See the top of this file.");

/* British National Grid (OSGB36) -> WGS84. The same Ordnance Survey
 * mathematics as osgbToWgs84 in scripts/fetch-data.mjs; accurate to a few
 * metres, which is a line's width on the map. */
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
    M = b * F0 * ((1 + n + 1.25 * n2 + 1.25 * n3) * dl
      - (3 * n + 3 * n2 + 2.625 * n3) * Math.sin(dl) * Math.cos(sl)
      + (1.875 * n2 + 1.875 * n3) * Math.sin(2 * dl) * Math.cos(2 * sl)
      - (35 / 24) * n3 * Math.sin(3 * dl) * Math.cos(3 * sl));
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
  const toCart = (la, lo, ea, eb) => {
    const ee2 = 1 - (eb * eb) / (ea * ea);
    const v = ea / Math.sqrt(1 - ee2 * Math.sin(la) ** 2);
    return [v * Math.cos(la) * Math.cos(lo), v * Math.cos(la) * Math.sin(lo), v * (1 - ee2) * Math.sin(la)];
  };
  const [x1, y1, z1] = toCart(phi, lam, a, b);
  const tx = 446.448, ty = -125.157, tz = 542.06, s = -20.4894e-6;
  const rx = (0.1502 / 3600) * (Math.PI / 180), ry = (0.247 / 3600) * (Math.PI / 180), rz = (0.8421 / 3600) * (Math.PI / 180);
  const x2 = tx + (1 + s) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + s) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + s) * z1;
  const wa = 6378137, wb = 6356752.3141, we2 = 1 - (wb * wb) / (wa * wa);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let wlat = Math.atan2(z2, p * (1 - we2));
  for (let i = 0; i < 6; i++) { const v = wa / Math.sqrt(1 - we2 * Math.sin(wlat) ** 2); wlat = Math.atan2(z2 + we2 * v * Math.sin(wlat), p); }
  return [Math.round(((wlat * 180) / Math.PI) * 1e5) / 1e5, Math.round(((Math.atan2(y2, x2) * 180) / Math.PI) * 1e5) / 1e5];
}

const partsOf = (g) => (g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : []);
const inside = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
const lengthOf = (l) => l.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - l[i - 1][0], p[1] - l[i - 1][1]) : 0), 0);

/* Douglas-Peucker in metres: drops points that move the line by under 2 m,
 * so the page carries a third of the coordinates and the line looks the same. */
function simplify(l, tol = 2) {
  if (l.length < 3) return l;
  const keep = new Uint8Array(l.length); keep[0] = keep[l.length - 1] = 1;
  const stack = [[0, l.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop(); let worst = 0, at = -1;
    const [ax, ay] = l[i], [bx, by] = l[j], dx = bx - ax, dy = by - ay, d2 = dx * dx + dy * dy;
    for (let k = i + 1; k < j; k++) {
      const t = d2 ? Math.max(0, Math.min(1, ((l[k][0] - ax) * dx + (l[k][1] - ay) * dy) / d2)) : 0;
      const d = Math.hypot(l[k][0] - (ax + t * dx), l[k][1] - (ay + t * dy));
      if (d > worst) { worst = d; at = k; }
    }
    if (worst > tol) { keep[at] = 1; stack.push([i, at], [at, j]); }
  }
  return l.filter((_, k) => keep[k]);
}
const toLatLng = (l) => simplify(l).map((p) => osgbToWgs84(p[0], p[1]));

const SMALL = new Set(["to", "and", "the", "of", "at"]);
/* The data file prints most descriptions in capitals. Ordinary case, and
 * nothing else changed; a description already in mixed case is left alone. */
function ordinaryCase(s) {
  if (!s || s !== s.toUpperCase()) return s || "";
  return s.split(/\s+/).map((w, i) => {
    if (/^[A-Z]{1,3}\d+[A-Za-z]?$/.test(w)) return w;
    if (i > 0 && SMALL.has(w.toLowerCase())) return w.toLowerCase();
    if (w.startsWith("(")) return "(" + w.charAt(1) + w.slice(2).toLowerCase();
    return w.charAt(0) + w.slice(1).toLowerCase();
  }).join(" ");
}

const core = JSON.parse(readFileSync(CORE, "utf8"));
const crs = JSON.stringify(core.crs || "");
if (!crs.includes("27700")) refuse(CORE + " is not in British National Grid (EPSG:27700).");
const sample = core.features && core.features[0] && core.features[0].properties;
if (!sample || !("path_name" in sample) || !("notes" in sample) || !("local_authority" in sample)) {
  refuse(CORE + " does not have the fields path_name, notes and local_authority.");
}

const byCode = new Map();
let supplied = "";
for (const f of core.features) {
  const p = f.properties;
  if (p.local_authority !== COUNCIL || !f.geometry) continue;
  const parts = partsOf(f.geometry);
  if (!parts.some((l) => l.some((q) => inside(q, BOX)))) continue;
  const code = (p.path_name || "").trim();
  if (!code) continue;
  const note = p.notes || "";
  const proposed = /Core Path \(Proposed\)/i.test(note);
  const desc = ordinaryCase(note.replace(/,?\s*Core Path \((Existing|Proposed)\)/i, "").replace(/^[\s,]+|[\s,]+$/g, ""));
  const e = byCode.get(code) || { code, desc: "", proposed, metres: 0, parts: [] };
  e.desc = e.desc || desc; e.proposed = e.proposed || proposed;
  for (const l of parts) { e.metres += lengthOf(l); e.parts.push(l); }
  byCode.set(code, e);
  if ((p.sh_date_uploaded || "") > supplied) supplied = p.sh_date_uploaded;
}
if (byCode.size < 10) refuse("only " + byCode.size + " core paths found in the box; expected about 25.");

function areaOf(e) {
  let x = 0, y = 0, n = 0;
  for (const l of e.parts) for (const q of l) { x += q[0]; y += q[1]; n++; }
  x /= n; y /= n;
  return x < 218500 ? "Great Cumbrae" : y < 656300 ? "Fairlie" : y > 665500 ? "Skelmorlie" : "Largs";
}
const num = (c) => { const m = /^NC(\d+)/.exec(c); return m ? Number(m[1]) : 9999; };
const paths = [...byCode.values()].map((e) => {
  const name = e.desc || MAP_NAME[e.code] || "";
  const lines = e.parts.map(toLatLng);
  const lats = lines.flat().map((p) => p[0]), lngs = lines.flat().map((p) => p[1]);
  return {
    code: e.code,
    name,
    nameFrom: e.desc ? "data" : MAP_NAME[e.code] ? "map" : "",
    surface: e.proposed ? "" : SURFACE[e.code] || "",
    proposed: e.proposed,
    metres: Math.round(e.metres),
    area: areaOf(e),
    bounds: [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]],
    lines,
  };
}).sort((a, b) => num(a.code) - num(b.code) || a.code.localeCompare(b.code));

/* The cycling file: the council's own lines in the box. Cut where they leave
 * the map's extent, so a route to Ardrossan does not drag the map south. */
const cyc = JSON.parse(readFileSync(CYCLE, "utf8"));
const cycleLines = [];
let cyclePublished = "";
for (const f of cyc.features) {
  const p = f.properties || {};
  if (p.local_authority !== COUNCIL || !f.geometry) continue;
  if ((p.last_published_on || "") > cyclePublished) cyclePublished = p.last_published_on;
  for (const l of partsOf(f.geometry)) {
    let run = [];
    for (const q of l) {
      if (inside(q, CLIP)) run.push(q);
      else { if (run.length > 1) cycleLines.push(toLatLng(run)); run = []; }
    }
    if (run.length > 1) cycleLines.push(toLatLng(run));
  }
}

const out = {
  _comment: "Made by scripts/make-walks.mjs from Improvement Service Spatial Hub open data (OGL). Do not edit by hand: change the script and run it again. Names and surfaces: see the note at the top of the script.",
  made: new Date().toISOString().slice(0, 10),
  corePathsSupplied: supplied,
  cyclePublished,
  count: paths.length,
  totalKm: Math.round(paths.reduce((s, p) => s + p.metres, 0) / 1000),
  areas: AREAS.map((a) => ({ name: a, paths: paths.filter((p) => p.area === a) })).filter((a) => a.paths.length),
  cycle: cycleLines,
};
writeFileSync(OUT, JSON.stringify(out) + "\n");
const pts = paths.reduce((s, p) => s + p.lines.reduce((t, l) => t + l.length, 0), 0);
console.log("Wrote " + OUT + ": " + paths.length + " core paths, " + out.totalKm + " km, " + pts + " points; "
  + cycleLines.length + " cycle route pieces. Council last supplied core paths " + supplied + ".");
for (const a of out.areas) console.log("  " + a.name + ": " + a.paths.map((p) => p.code + (p.name ? "" : " (no name)")).join(", "));
