// Walking routes for the dispatch lines on the Tactical Map.
//
// A dispatched rescuer's line follows a walking route from the public OSRM
// foot server (routing.openstreetmap.de). If that fails, the OSRM demo car
// router gives a road route instead: its duration is car time, so it is never
// an ETA. If both fail the map draws a straight (dashed) line.
//
// Plain JS with no browser or React imports, so `node --test` can run it.
// RouteCache keeps one route per rescuer and sends at most one request at a
// time; the geometry helpers cut the route at the rescuer's drawn position so
// the line starts at the marker as it glides.
import { distanceM } from "./loraRange.js";

export const FOOT_ROUTE_URL = "https://routing.openstreetmap.de/routed-foot/route/v1/foot";
export const ROAD_ROUTE_URL = "https://router.project-osrm.org/route/v1/driving";

export const ROUTE_TIMEOUT_MS = 6000;   // per request
export const ROUTE_MAX_AGE_MS = 30000;  // re-fetch a route older than this
export const OFF_ROUTE_M = 30;          // ...or when the rescuer is this far from it
export const TARGET_MOVED_M = 40;       // ...or the target moved this far
// Least time between two requests for one rescuer. Stops a rescuer standing
// far from any mapped path (always "off route") from asking every second.
export const ROUTE_MIN_GAP_MS = 10000;
export const ROUTE_FAIL_GAP_MS = 30000; // after a failed request
export const ROUTES_PER_CYCLE = 10;     // rescuers queued per update
export const DIRECT_ENTER_M = 60;       // closer than this: direct line
export const DIRECT_EXIT_M = 90;        // back to the road route only above this
export const TARGET_JOIN_M = 2;         // route end farther from target: add the target
const SAME_POINT_M = 0.05;
const EARLIEST_SEGMENT_SLACK_M = 5;

const EARTH_M = 6371008.8;
const M_PER_DEG = (Math.PI / 180) * EARTH_M;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function routeUrl(base, from, to) {
  const c = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;
  return `${base}/${c(from)};${c(to)}?overview=full&geometries=geojson`;
}

/** The first route of an OSRM answer as { coords: [[lng, lat], ...], distanceM, durationS }, or null. */
export function parseRouteResponse(json) {
  if (!json || json.code !== "Ok" || !Array.isArray(json.routes) || !json.routes.length) return null;
  const route = json.routes[0];
  const raw = route?.geometry?.coordinates;
  if (!Array.isArray(raw)) return null;
  const coords = raw
    .filter((p) => Array.isArray(p) && isNum(p[0]) && isNum(p[1]))
    .map((p) => [p[0], p[1]]);
  if (coords.length < 2) return null;
  return {
    coords,
    distanceM: isNum(route.distance) ? route.distance : null,
    durationS: isNum(route.duration) ? route.duration : null,
  };
}

async function fetchFrom(base, from, to, fetchImpl, timeoutMs, signal) {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.("abort", onAbort);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(routeUrl(base, from, to), { signal: controller.signal });
    if (!res || !res.ok) return null;
    // Still under the timer: a stalled body is aborted too.
    return parseRouteResponse(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * Route from `from` to `to` ({ lat, lng } each): walking first, then the car
 * router. Resolves to { coords, distanceM, durationS, profile } or null.
 * `durationS` is null for the car route, which is not walking time.
 */
export async function fetchRoute(from, to, { fetchImpl, timeoutMs = ROUTE_TIMEOUT_MS, signal } = {}) {
  const doFetch = fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!doFetch) return null;
  if (![from?.lat, from?.lng, to?.lat, to?.lng].every(isNum)) return null;
  const foot = await fetchFrom(FOOT_ROUTE_URL, from, to, doFetch, timeoutMs, signal);
  if (foot) return { ...foot, profile: "foot" };
  const road = await fetchFrom(ROAD_ROUTE_URL, from, to, doFetch, timeoutMs, signal);
  if (road) return { ...road, durationS: null, profile: "driving" };
  return null;
}

// ---- Geometry -------------------------------------------------------------
// Flat x/y meters around a point: plenty for city-sized distances.

function toXY(lng, lat, origin, cosLat) {
  return [(lng - origin.lng) * M_PER_DEG * cosLat, (lat - origin.lat) * M_PER_DEG];
}

/**
 * Nearest place on the polyline `coords` ([[lng, lat], ...]) to `point`
 * ({ lat, lng }): { index (segment start), lng, lat, distanceM }, or null for
 * an empty line. Where the line passes the point more than once (out and back
 * along a street), the earliest pass within a few meters of the nearest wins,
 * so the part still ahead is kept.
 */
export function projectOntoPolyline(point, coords) {
  if (!point || !Array.isArray(coords) || coords.length === 0) return null;
  if (coords.length === 1) {
    const [lng, lat] = coords[0];
    return { index: 0, lng, lat, distanceM: distanceM(point.lat, point.lng, lat, lng) };
  }
  const cosLat = Math.cos((point.lat * Math.PI) / 180);
  const hits = [];
  let best = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const [ax, ay] = toXY(coords[i][0], coords[i][1], point, cosLat);
    const [bx, by] = toXY(coords[i + 1][0], coords[i + 1][1], point, cosLat);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = Math.hypot(px, py);
    hits.push({ index: i, px, py, d });
    if (d < best) best = d;
  }
  const hit = hits.find((h) => h.d <= best + EARLIEST_SEGMENT_SLACK_M);
  return {
    index: hit.index,
    lng: point.lng + hit.px / (M_PER_DEG * cosLat),
    lat: point.lat + hit.py / M_PER_DEG,
    distanceM: hit.d,
  };
}

/** Meters from `point` to the polyline, Infinity for an empty line. */
export function distanceToPolylineM(point, coords) {
  return projectOntoPolyline(point, coords)?.distanceM ?? Infinity;
}

function pushDistinct(line, p) {
  const last = line[line.length - 1];
  if (last && distanceM(last[1], last[0], p[1], p[0]) < SAME_POINT_M) return;
  line.push(p);
}

/**
 * The line to draw now: from `pos` (the marker's drawn position) onto the
 * route where it is nearest, along the rest of the route (the part already
 * passed is dropped), then on to `target` if the route ends more than ~2 m
 * from it. Always at least two points.
 */
export function liveRouteLine(pos, coords, target, joinM = TARGET_JOIN_M) {
  const line = [[pos.lng, pos.lat]];
  const proj = projectOntoPolyline(pos, coords);
  if (proj) {
    pushDistinct(line, [proj.lng, proj.lat]);
    for (let i = proj.index + 1; i < coords.length; i++) pushDistinct(line, [coords[i][0], coords[i][1]]);
  }
  if (target) {
    const last = line[line.length - 1];
    if (line.length < 2 || distanceM(last[1], last[0], target.lat, target.lng) > joinM) {
      line.push([target.lng, target.lat]);
    }
  }
  if (line.length < 2) line.push([...line[0]]);
  return line;
}

/**
 * "direct" (straight line) within DIRECT_ENTER_M of the target, "road" above
 * DIRECT_EXIT_M; in between it keeps `prev` so the line does not flicker.
 */
export function nextRouteMode(prev, distanceToTargetM) {
  if (!isNum(distanceToTargetM)) return prev ?? "road";
  if (distanceToTargetM <= DIRECT_ENTER_M) return "direct";
  if (distanceToTargetM > DIRECT_EXIT_M) return "road";
  return prev ?? "direct";
}

/** Whether `cached` no longer fits request `req` ({ from, to }) at `nowMs`. */
export function routeIsStale(cached, req, nowMs) {
  if (!cached) return true;
  if (nowMs - cached.fetchedAt > ROUTE_MAX_AGE_MS) return true;
  if (distanceM(cached.to.lat, cached.to.lng, req.to.lat, req.to.lng) > TARGET_MOVED_M) return true;
  return distanceToPolylineM(req.from, cached.coords) > OFF_ROUTE_M;
}

// ---- Cache and queue -------------------------------------------------------

/**
 * One route per rescuer. Call update() with the current dispatches; it queues
 * the stale ones (at most ROUTES_PER_CYCLE new per call) and fetches them one
 * at a time. onChange(key) runs when a rescuer's route changes.
 */
export class RouteCache {
  constructor({ fetchRoute: fetchFn = fetchRoute, now = () => Date.now(), onChange = () => {} } = {}) {
    this.fetchFn = fetchFn;
    this.now = now;
    this.onChange = onChange;
    this.routes = new Map();      // key -> { coords, from, to, fetchedAt, profile, distanceM, durationS }
    this.nextAllowed = new Map(); // key -> earliest time of the next request
    this.pending = new Map();     // key -> latest request; insertion order is the queue
    this.live = new Set();
    this.inFlight = null;         // { key, controller, promise }
    this.destroyed = false;
  }

  get(key) {
    return this.routes.get(key) || null;
  }

  /**
   * `requests`: [{ key, from: { lat, lng }, to: { lat, lng }, fetch }] for
   * every dispatched rescuer. `fetch: false` (offline, or close enough for a
   * direct line) keeps the cached route but asks for no new one. Keys left
   * out are forgotten.
   */
  update(requests) {
    if (this.destroyed) return;
    const nowMs = this.now();
    this.live = new Set(requests.map((r) => r.key));
    for (const map of [this.routes, this.nextAllowed, this.pending]) {
      for (const key of [...map.keys()]) if (!this.live.has(key)) map.delete(key);
    }

    let queued = 0;
    for (const req of requests) {
      if (!req.fetch) {
        this.pending.delete(req.key);
        continue;
      }
      if (this.pending.has(req.key)) {
        this.pending.set(req.key, req); // keeps its place, newest positions
        continue;
      }
      if (this.inFlight?.key === req.key) continue;
      if (queued >= ROUTES_PER_CYCLE) continue;
      if (nowMs < (this.nextAllowed.get(req.key) ?? -Infinity)) continue;
      if (!routeIsStale(this.routes.get(req.key), req, nowMs)) continue;
      this.pending.set(req.key, req);
      queued += 1;
    }
    this.pump();
  }

  pump() {
    if (this.inFlight || this.destroyed) return;
    const next = this.pending.entries().next();
    if (next.done) return;
    const [key, req] = next.value;
    this.pending.delete(key);
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.fetchFn(req.from, req.to, { signal: controller.signal }))
      .catch(() => null)
      .then((result) => this.finish(key, req, result));
    this.inFlight = { key, controller, promise };
  }

  finish(key, req, result) {
    if (this.destroyed) return;
    this.inFlight = null;
    if (this.live.has(key)) {
      const nowMs = this.now();
      if (result) {
        this.routes.set(key, { ...result, from: req.from, to: req.to, fetchedAt: nowMs });
        this.nextAllowed.set(key, nowMs + ROUTE_MIN_GAP_MS);
        this.onChange(key);
      } else {
        this.nextAllowed.set(key, nowMs + ROUTE_FAIL_GAP_MS);
        // An old route to a target that has since moved away is dropped;
        // one that still leads there is better than a straight line.
        const old = this.routes.get(key);
        if (old && distanceM(old.to.lat, old.to.lng, req.to.lat, req.to.lng) > TARGET_MOVED_M) {
          this.routes.delete(key);
          this.onChange(key);
        }
      }
    }
    this.pump();
  }

  /** Resolves once nothing is in flight or queued (for tests). */
  async settled() {
    while (this.inFlight) await this.inFlight.promise;
  }

  destroy() {
    this.destroyed = true;
    this.inFlight?.controller.abort();
    this.inFlight = null;
    this.routes.clear();
    this.nextAllowed.clear();
    this.pending.clear();
  }
}
