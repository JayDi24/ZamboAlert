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
/** Farther than this from the drawn road route counts as off route. */
export const OFF_ROUTE_M = 40;
/** A road route older than this is fetched again. */
export const ROUTE_MAX_AGE_MS = 60_000;
/** Never ask for a route more often than this. */
export const REROUTE_MIN_INTERVAL_MS = 15_000;
/** Arrival counts within this distance (or the GPS accuracy, if larger). */
export const ARRIVAL_RADIUS_M = 20;
/** Tapping an SOS pin this close (or within the GPS accuracy) opens its status. */
export const STATUS_REACH_M = 30;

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

/** OSRM public demo server route URL (driving profile, full GeoJSON geometry). */
export function osrmRouteUrl(from: LatLng, to: LatLng): string {
  const f = (n: number) => n.toFixed(6);
  return (
    'https://router.project-osrm.org/route/v1/driving/' +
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
  /** Compass heading (degrees), used when the GPS speed is too low. */
  compass?: number | null;
  /** Heading shown before this fix. */
  previous?: number | null;
}

/**
 * Which way the rescuer is heading, in degrees, or null when unknown:
 * 1. the GPS heading while moving at 0.7 m/s or more,
 * 2. else the compass, when given,
 * 3. else the bearing from `lastFix` when it is 3 m or more away,
 * 4. else the previous heading.
 */
export function pickHeading({ fix, lastFix, compass, previous }: HeadingInput): number | null {
  const speed = fix.speed;
  if (typeof speed === 'number' && Number.isFinite(speed) && speed >= HEADING_MIN_SPEED_MPS && isHeading(fix.heading)) {
    return normalizeDeg(fix.heading);
  }
  if (isHeading(compass)) return normalizeDeg(compass);
  if (lastFix && isValidLatLng(lastFix) && distanceM(lastFix, fix) >= HEADING_MIN_MOVE_M) {
    return bearingDeg(lastFix, fix);
  }
  return isHeading(previous) ? normalizeDeg(previous) : null;
}

export interface RerouteInput {
  now: number;
  /** When the last route request started (success or not); null if none yet. */
  lastAttemptAt: number | null;
  position: LatLng | null;
  route: { coords: RoutePoint[]; fetchedAt: number; target?: LatLng | null } | null;
  /** Current target: a route drawn to where it was before it moved is stale. */
  target?: LatLng | null;
}

/**
 * True when a new road route should be requested: none yet, off route by more
 * than 40 m, older than 60 s, or the target moved more than 40 m since. Never
 * within 15 s of the previous request, and never without a position.
 */
export function shouldReroute({ now, lastAttemptAt, position, route, target }: RerouteInput): boolean {
  if (!position || !isValidLatLng(position)) return false;
  if (lastAttemptAt !== null && now - lastAttemptAt < REROUTE_MIN_INTERVAL_MS) return false;
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) return true;
  if (now - route.fetchedAt > ROUTE_MAX_AGE_MS) return true;
  if (distanceToPolylineM(position, route.coords) > OFF_ROUTE_M) return true;
  if (target && route.target && isValidLatLng(target) && distanceM(target, route.target) > OFF_ROUTE_M) return true;
  return false;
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
