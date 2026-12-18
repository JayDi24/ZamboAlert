// Pure helpers for the rescuer GPS map: distances, bearings, labels, the road
// route to a selected SOS from OSRM and when to ask for a new one.
// No React Native or Expo imports, so `node --test` can load this file.

export interface LatLng {
  lat: number;
  lng: number;
}

/** [lat, lng] pair, the order Leaflet uses. */
export type RoutePoint = [number, number];

export interface ParsedRoute {
  coords: RoutePoint[];
  distanceM: number;
  durationS: number;
}

const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Walking pace used for the straight-line ETA. */
export const WALKING_SPEED_MPS = 1.4;
/** Below this GPS speed the GPS heading is noise. */
export const HEADING_MIN_SPEED_MPS = 0.7;
/** Moves shorter than this between fixes give no usable bearing. */
export const HEADING_MIN_MOVE_M = 3;
/** A target that moved farther than this since its route was drawn makes the route stale. */
export const OFF_ROUTE_M = 40;
/**
 * Farther than this from the drawn road route counts as off route (or the
 * rescuer's GPS accuracy, if larger: see `offRouteThresholdM`).
 */
export const OFF_ROUTE_MIN_M = 25;
/** A road route older than this is fetched again. */
export const ROUTE_MAX_AGE_MS = 60_000;
/** Never ask for a route more often than this (no route yet, old route, target moved). */
export const REROUTE_MIN_INTERVAL_MS = 15_000;
/** Off route, a new route may be asked for this soon after the previous request. */
export const REROUTE_OFF_ROUTE_MIN_INTERVAL_MS = 8_000;
/** Closer than this (straight line) the route is a direct line, no road route. */
export const CLOSE_DIRECT_M = 60;
/** A direct line switches back to a road route only farther than this. */
export const CLOSE_ROAD_M = 90;
/** A target position older than this is drawn faded. */
export const TARGET_STALE_MS = 60_000;
/** The last leg (road end -> pin) is added when the route ends farther than this from the pin. */
export const LAST_LEG_MIN_M = 2;
/** Arrival counts within this distance (or the GPS accuracy, if larger). */
export const ARRIVAL_RADIUS_M = 20;

export function isValidLatLng(p: unknown): p is LatLng {
  if (!p || typeof p !== 'object') return false;
  const { lat, lng } = p as { lat?: unknown; lng?: unknown };
  return (
    typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180
  );
}

/**
 * A map pin with a real position (a route can be drawn to it). A live SOS
 * without a GPS fix is pinned at the rescuer's own position (heard nearby), so no.
 */
export function isNavigableVictim(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const { lat, lng, isLive, hasGpsFix } = v as { lat?: unknown; lng?: unknown; isLive?: unknown; hasGpsFix?: unknown };
  if (!isValidLatLng({ lat, lng })) return false;
  return isLive ? Boolean(hasGpsFix) : true;
}

/** Great-circle distance in metres. */
export function distanceM(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from `a` to `b`, degrees clockwise from north, 0 to <360. */
export function bearingDeg(a: LatLng, b: LatLng): number {
  const phi1 = toRad(a.lat);
  const phi2 = toRad(b.lat);
  const dLng = toRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLng);
  return normalizeDeg(toDeg(Math.atan2(y, x)));
}

export function normalizeDeg(deg: number): number {
  const d = deg % 360;
  return d < 0 ? d + 360 : d;
}

const COMPASS_LABELS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** Eight-point compass label for a bearing: N, NE, E, SE, S, SW, W, NW. */
export function compassLabel(deg: number): string {
  if (!Number.isFinite(deg)) return '';
  return COMPASS_LABELS[Math.round(normalizeDeg(deg) / 45) % 8];
}

/** `85 m` below a kilometre, else `1.2 km`. */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  const rounded = Math.round(meters);
  if (rounded < 1000) return `${rounded} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

/** `<1 min`, `4 min`, `1 h 5 min` (or `2 h` on the hour). */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return '<1 min';
  const totalMin = Math.round(seconds / 60);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Seconds to walk a straight-line distance at 1.4 m/s. */
export function straightEtaS(meters: number): number {
  if (!Number.isFinite(meters) || meters <= 0) return 0;
  return meters / WALKING_SPEED_MPS;
}

/** Closest point on the polyline: distance to it, segment index, and how far along that segment (0..1). */
interface Projection {
  distanceM: number;
  segment: number;
  t: number;
}

function projectOnPolyline(point: LatLng, line: RoutePoint[]): Projection | null {
  if (!Array.isArray(line) || line.length === 0) return null;
  // Local flat plane around the point: plenty accurate over a few kilometres.
  const cosLat = Math.cos(toRad(point.lat));
  const mPerDegLat = (Math.PI / 180) * EARTH_RADIUS_M;
  const toXY = (p: RoutePoint) => ({
    x: (p[1] - point.lng) * mPerDegLat * cosLat,
    y: (p[0] - point.lat) * mPerDegLat,
  });
  if (line.length === 1) {
    const a = toXY(line[0]);
    return { distanceM: Math.hypot(a.x, a.y), segment: 0, t: 0 };
  }
  let best: Projection | null = null;
  for (let i = 0; i < line.length - 1; i++) {
    const a = toXY(line[i]);
    const b = toXY(line[i + 1]);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / len2));
    const d = Math.hypot(a.x + dx * t, a.y + dy * t);
    if (!best || d < best.distanceM) best = { distanceM: d, segment: i, t };
  }
  return best;
}

/** Shortest distance in metres from a point to a polyline; Infinity for an empty line. */
export function distanceToPolylineM(point: LatLng, line: RoutePoint[]): number {
  const p = projectOnPolyline(point, line);
  return p ? p.distanceM : Number.POSITIVE_INFINITY;
}

/** Length of a polyline in metres. */
export function polylineLengthM(line: RoutePoint[]): number {
  let total = 0;
  for (let i = 0; i < line.length - 1; i++) {
    total += distanceM({ lat: line[i][0], lng: line[i][1] }, { lat: line[i + 1][0], lng: line[i + 1][1] });
  }
  return total;
}

/**
 * Road distance still to go: from the point to the closest spot on the route,
 * then along the route to its end. Null for an empty route.
 */
export function remainingRouteM(point: LatLng, line: RoutePoint[]): number | null {
  const p = projectOnPolyline(point, line);
  if (!p) return null;
  if (line.length === 1) return p.distanceM;
  const a = line[p.segment];
  const b = line[p.segment + 1];
  const onRoute = { lat: a[0] + (b[0] - a[0]) * p.t, lng: a[1] + (b[1] - a[1]) * p.t };
  let along = distanceM(onRoute, { lat: b[0], lng: b[1] });
  along += polylineLengthM(line.slice(p.segment + 1));
  return p.distanceM + along;
}

/**
 * Distance still to go on a road route: to the route, along it, then from its
 * last point (the road nearest the target) on to the target itself.
 */
export function remainingRoadM(point: LatLng, line: RoutePoint[], target: LatLng): number | null {
  const along = remainingRouteM(point, line);
  if (along === null) return null;
  const end = line[line.length - 1];
  return along + distanceM({ lat: end[0], lng: end[1] }, target);
}

const MIN_STEP_M = 0.5;
const toPoint = (p: LatLng): RoutePoint => [p.lat, p.lng];
const toLatLng = (p: RoutePoint): LatLng => ({ lat: p[0], lng: p[1] });

/**
 * The line to draw from the rescuer to the target along a road route, redone
 * on each position with no network call: it starts exactly at `dot`, goes to
 * the closest spot on the route (dropping the points already passed), on along
 * the rest of the route, then to the target when the route ends more than 2 m
 * from it (road end -> pin). Past the route's end it is the straight line
 * dot -> target; with no route as well. [lat, lng] points.
 */
export function buildRouteLine(dot: LatLng, coords: RoutePoint[] | null | undefined, target: LatLng): RoutePoint[] {
  const out: RoutePoint[] = [toPoint(dot)];
  const push = (p: RoutePoint) => {
    if (distanceM(toLatLng(out[out.length - 1]), toLatLng(p)) >= MIN_STEP_M) out.push(p);
  };
  const line = Array.isArray(coords) ? coords : [];
  const p = projectOnPolyline(dot, line);
  if (p) {
    if (line.length === 1) {
      push(line[0]);
    } else if (!(p.segment === line.length - 2 && p.t >= 1)) {
      const a = line[p.segment];
      const b = line[p.segment + 1];
      push([a[0] + (b[0] - a[0]) * p.t, a[1] + (b[1] - a[1]) * p.t]);
      for (let i = p.segment + 1; i < line.length; i++) push(line[i]);
    }
  }
  const last = out[out.length - 1];
  if (out.length === 1 || distanceM(toLatLng(last), target) > LAST_LEG_MIN_M) out.push(toPoint(target));
  return out;
}

/**
 * True while the straight distance calls for a direct line instead of a road
 * route: under 60 m, and once direct, until farther than 90 m (no flicker).
 * An unknown distance keeps the current mode.
 */
export function isDirectRange(straightM: number | null | undefined, wasDirect: boolean): boolean {
  if (typeof straightM !== 'number' || !Number.isFinite(straightM)) return wasDirect;
  return wasDirect ? straightM <= CLOSE_ROAD_M : straightM < CLOSE_DIRECT_M;
}

/** A route answer with its duration replaced by the walking time for its distance. */
export function withWalkingEta(route: ParsedRoute): ParsedRoute {
  return { ...route, durationS: straightEtaS(route.distanceM) };
}

/** True when the target's position (ms) is known and older than 60 s. */
export function isTargetFixStale(fixAt: number | null | undefined, now: number): boolean {
  if (typeof fixAt !== 'number' || !Number.isFinite(fixAt)) return false;
  return now - fixAt > TARGET_STALE_MS;
}

/** Off-route distance: 25 m, or the rescuer's GPS accuracy when larger. */
export function offRouteThresholdM(accuracyM?: number | null): number {
  const accuracy = typeof accuracyM === 'number' && Number.isFinite(accuracyM) && accuracyM > 0 ? accuracyM : 0;
  return Math.max(OFF_ROUTE_MIN_M, accuracy);
}

/** The route's own duration, scaled by how much of its distance is left. */
export function scaledRouteEtaS(remainingM: number, routeDistanceM: number, routeDurationS: number): number {
  if (!Number.isFinite(remainingM) || remainingM <= 0) return 0;
  if (!Number.isFinite(routeDistanceM) || routeDistanceM <= 0 || !Number.isFinite(routeDurationS)) {
    return straightEtaS(remainingM);
  }
  return routeDurationS * (remainingM / routeDistanceM);
}

/**
 * Reads an OSRM `route` answer (`geometries=geojson`). Returns the first route
 * as [lat, lng] points with its distance (m) and duration (s), or null when the
 * answer is not a usable route.
 */
export function parseOsrmRoute(data: unknown): ParsedRoute | null {
  if (!data || typeof data !== 'object') return null;
  const body = data as { code?: unknown; routes?: unknown };
  if (body.code !== 'Ok' || !Array.isArray(body.routes) || body.routes.length === 0) return null;
  const route = body.routes[0] as { geometry?: unknown; distance?: unknown; duration?: unknown } | null;
  if (!route || typeof route !== 'object') return null;
  const { distance, duration } = route;
  if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0) return null;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) return null;
  const geometry = route.geometry as { coordinates?: unknown } | null;
  if (!geometry || typeof geometry !== 'object' || !Array.isArray(geometry.coordinates)) return null;
  const coords: RoutePoint[] = [];
  for (const pair of geometry.coordinates) {
    if (!Array.isArray(pair) || pair.length < 2) return null;
    const [lng, lat] = pair;
    if (!isValidLatLng({ lat, lng })) return null;
    coords.push([lat as number, lng as number]);
  }
  if (coords.length < 2) return null;
  return { coords, distanceM: distance, durationS: duration };
}

/**
 * OSRM public demo server route URL (driving profile, full GeoJSON geometry).
 * That server ignores the foot profile: its duration is a car's, so only its
 * geometry and distance are used (`withWalkingEta`).
 */
export function osrmRouteUrl(from: LatLng, to: LatLng): string {
  const f = (n: number) => n.toFixed(6);
  return (
    'https://router.project-osrm.org/route/v1/driving/' +
    `${f(from.lng)},${f(from.lat)};${f(to.lng)},${f(to.lat)}` +
    '?overview=full&geometries=geojson'
  );
}

/**
 * Walking route URL (OSRM foot profile at routing.openstreetmap.de, full
 * GeoJSON geometry, same answer shape as `osrmRouteUrl`).
 */
export function walkRouteUrl(from: LatLng, to: LatLng): string {
  const f = (n: number) => n.toFixed(6);
  return (
    'https://routing.openstreetmap.de/routed-foot/route/v1/foot/' +
    `${f(from.lng)},${f(from.lat)};${f(to.lng)},${f(to.lat)}` +
    '?overview=full&geometries=geojson'
  );
}

const isHeading = (h: unknown): h is number => typeof h === 'number' && Number.isFinite(h) && h >= 0;

export interface HeadingInput {
  /** The newest GPS fix. */
  fix: LatLng & { heading?: number | null; speed?: number | null };
  /** The fix the last movement bearing was measured from, if any. */
  lastFix?: LatLng | null;
  /** Compass heading (degrees): where the phone points. */
  compass?: number | null;
  /** Heading shown before this fix. */
  previous?: number | null;
}

/**
 * Which way the rescuer faces, in degrees, or null when unknown. Like the
 * Google Maps beam, the phone's compass wins at any speed: standing, walking
 * or navigating, the cone turns as the phone turns. Without a compass:
 * 1. the GPS heading while moving at 0.7 m/s or more,
 * 2. else the bearing from `lastFix` when it is 3 m or more away,
 * 3. else the previous heading.
 */
export function pickHeading({ fix, lastFix, compass, previous }: HeadingInput): number | null {
  if (isHeading(compass)) return normalizeDeg(compass);
  const speed = fix.speed;
  if (typeof speed === 'number' && Number.isFinite(speed) && speed >= HEADING_MIN_SPEED_MPS && isHeading(fix.heading)) {
    return normalizeDeg(fix.heading);
  }
  if (lastFix && isValidLatLng(lastFix) && distanceM(lastFix, fix) >= HEADING_MIN_MOVE_M) {
    return bearingDeg(lastFix, fix);
  }
  return isHeading(previous) ? normalizeDeg(previous) : null;
}

/** How much of each new compass reading is taken (0-1): lower is calmer, higher follows faster. */
export const COMPASS_SMOOTHING = 0.25;

/**
 * The next smoothed compass heading: moves `factor` of the way from `previous`
 * to `reading`, the short way round (350 -> 10 passes through 0, never back
 * through 180), so a shaking hand does not shake the cone. Null previous:
 * the reading itself.
 */
export function smoothHeading(previous: number | null, reading: number, factor: number = COMPASS_SMOOTHING): number {
  const target = normalizeDeg(reading);
  if (previous === null || !Number.isFinite(previous)) return target;
  const from = normalizeDeg(previous);
  let delta = target - from;
  if (delta > 180) delta -= 360;
  else if (delta < -180) delta += 360;
  return normalizeDeg(from + delta * factor);
}

/** Phone compass calibration 0-3 (Expo's scale, both platforms): 1 or less is too rough to trust. */
export function compassNeedsCalibration(accuracy: number | null | undefined): boolean {
  return typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy <= 1;
}

/** GPS accuracy worse than this shows "Weak GPS". */
export const WEAK_GPS_M = 30;

/** The GPS chip on the map: "GPS ±8 m", "Weak GPS ±45 m", or "Waiting for GPS". */
export function gpsAccuracyChip(
  accuracyM: number | null | undefined,
  hasFix: boolean,
): { text: string; tone: 'good' | 'weak' | 'none' } {
  if (!hasFix) return { text: 'Waiting for GPS', tone: 'none' };
  if (typeof accuracyM !== 'number' || !Number.isFinite(accuracyM) || accuracyM <= 0) {
    return { text: 'GPS on', tone: 'good' };
  }
  const m = Math.max(1, Math.round(accuracyM));
  return accuracyM > WEAK_GPS_M ? { text: `Weak GPS ±${m} m`, tone: 'weak' } : { text: `GPS ±${m} m`, tone: 'good' };
}

export interface RerouteInput {
  now: number;
  /** When the last route request started (success or not); null if none yet. */
  lastAttemptAt: number | null;
  position: LatLng | null;
  route: { coords: RoutePoint[]; fetchedAt: number; target?: LatLng | null } | null;
  /** Current target: a route drawn to where it was before it moved is stale. */
  target?: LatLng | null;
  /** The rescuer's GPS accuracy (m): off route only farther than this (or 25 m). */
  accuracy?: number | null;
}

/** Why a route needs redoing (see `rerouteReason`). */
export type RerouteReason = 'off-route' | 'no-route' | 'too-old' | 'target-moved';

/**
 * Why the route needs redoing, ignoring how long ago it was last asked for:
 * off route by more than 25 m (or the GPS accuracy, if larger), none yet,
 * older than 60 s, or the target moved more than 40 m since; null when it
 * still fits or there is no valid position.
 */
export function rerouteReason({
  now,
  position,
  route,
  target,
  accuracy,
}: Omit<RerouteInput, 'lastAttemptAt'>): RerouteReason | null {
  if (!position || !isValidLatLng(position)) return null;
  const hasRoute = Boolean(route && Array.isArray(route.coords) && route.coords.length >= 2);
  if (hasRoute && route && distanceToPolylineM(position, route.coords) > offRouteThresholdM(accuracy)) return 'off-route';
  if (!hasRoute || !route) return 'no-route';
  if (now - route.fetchedAt > ROUTE_MAX_AGE_MS) return 'too-old';
  if (target && route.target && isValidLatLng(target) && distanceM(target, route.target) > OFF_ROUTE_M) return 'target-moved';
  return null;
}

/**
 * True when a new road route should be requested: none yet, off route by more
 * than 25 m (or the GPS accuracy, if larger), older than 60 s, or the target
 * moved more than 40 m since. Off route, never within 8 s of the previous
 * request; otherwise never within 15 s. Never without a position.
 */
export function shouldReroute({ now, lastAttemptAt, position, route, target, accuracy }: RerouteInput): boolean {
  const reason = rerouteReason({ now, position, route, target, accuracy });
  if (!reason) return false;
  const since = lastAttemptAt === null ? Number.POSITIVE_INFINITY : now - lastAttemptAt;
  return since >= (reason === 'off-route' ? REROUTE_OFF_ROUTE_MIN_INTERVAL_MS : REROUTE_MIN_INTERVAL_MS);
}

/** An offline (on-phone) route is redone at most this often. */
export const OFFLINE_REROUTE_MIN_INTERVAL_MS = 3_000;

/**
 * True when the offline route should be computed again on the phone: for any
 * `rerouteReason` (no route, off route, older than 60 s, target moved), at
 * most once per 3 s since the last local computation (`lastAttemptAt`, null
 * if none yet). No network, so the 8 s / 15 s request spacing does not apply.
 */
export function shouldRecomputeOfflineRoute(input: RerouteInput): boolean {
  if (!rerouteReason(input)) return false;
  const { now, lastAttemptAt } = input;
  return lastAttemptAt === null || now - lastAttemptAt >= OFFLINE_REROUTE_MIN_INTERVAL_MS;
}

/** True when the rescuer is within `radiusM` (or the GPS accuracy, if larger) of the target. */
export function hasArrived(
  distanceToTargetM: number,
  accuracyM?: number | null,
  radiusM: number = ARRIVAL_RADIUS_M,
): boolean {
  if (!Number.isFinite(distanceToTargetM)) return false;
  const accuracy = typeof accuracyM === 'number' && Number.isFinite(accuracyM) ? accuracyM : 0;
  return distanceToTargetM <= Math.max(radiusM, accuracy);
}
