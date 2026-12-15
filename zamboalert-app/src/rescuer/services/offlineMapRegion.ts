// Rescuer map (MapLibre): the street style, the Zamboanga City area saved on
// the phone for offline use, and small helpers the map component draws with.
// No native imports here, so it runs under `node --test`.

/**
 * OpenFreeMap "Liberty" vector style (no key). MapLibre stores it, with its
 * sprites, fonts and tiles, in an offline pack the first time the map opens
 * with internet; after that the street map draws with no connection.
 */
export const OFFLINE_MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

/** [west, south, east, north] */
export type Bounds = [number, number, number, number];

/** The area kept offline: all of Zamboanga City, zoom 10-14 (vector tiles stop
 * at 14; closer zooms draw from them). Bump `version` to replace saved packs. */
export const OFFLINE_REGION = {
  name: 'zamboanga-city',
  version: 1,
  bounds: [121.85, 6.85, 122.4, 7.45] as Bounds,
  minZoom: 10,
  maxZoom: 14,
} as const;

/** Map opens here before any GPS fix (Zamboanga City Hall). */
export const DEFAULT_CENTER = { lat: 6.9394, lng: 122.0796 };
export const DEFAULT_ZOOM = 16;

export type OfflinePackMetadata = Record<string, unknown> | null | undefined;

/** The saved pack for this region and style (a different version is stale). */
export function isCurrentRegionPack(metadata: OfflinePackMetadata): boolean {
  return (
    !!metadata &&
    metadata.name === OFFLINE_REGION.name &&
    metadata.version === OFFLINE_REGION.version &&
    metadata.style === OFFLINE_MAP_STYLE_URL
  );
}

/** A pack this app made for the region, in any version. */
export function isRegionPack(metadata: OfflinePackMetadata): boolean {
  return !!metadata && metadata.name === OFFLINE_REGION.name;
}

export function regionPackMetadata() {
  return { name: OFFLINE_REGION.name, version: OFFLINE_REGION.version, style: OFFLINE_MAP_STYLE_URL };
}

/** What the map header shows about the saved street map. */
export type OfflineMapState =
  | { kind: 'checking' }
  | { kind: 'downloading'; percent: number }
  | { kind: 'paused'; percent: number }
  | { kind: 'ready' }
  | { kind: 'error'; message: string };

export type PackStatusLike = {
  state: 'inactive' | 'active' | 'complete' | string;
  percentage: number;
};

export function offlineMapState(status: PackStatusLike): OfflineMapState {
  const raw = Number(status.percentage);
  const percent = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.floor(raw))) : 0;
  if (status.state === 'complete' || percent >= 100) return { kind: 'ready' };
  if (status.state === 'active') return { kind: 'downloading', percent };
  return { kind: 'paused', percent };
}

/** Header badge: dot color and label. */
export function offlineMapBadge(state: OfflineMapState): { color: string; label: string } {
  switch (state.kind) {
    case 'ready':
      return { color: '#22c55e', label: 'OFFLINE READY' };
    case 'downloading':
      return { color: '#f59e0b', label: `SAVING ${state.percent}%` };
    case 'paused':
      return { color: '#f59e0b', label: `SAVE PAUSED ${state.percent}%` };
    case 'error':
      return { color: '#9ca3af', label: 'NOT SAVED' };
    default:
      return { color: '#d1d5db', label: 'LOADING' };
  }
}

/** Style used when the street style cannot load (no internet, nothing saved):
 * a plain background, so markers and routes still sit at their GPS positions. */
export const FALLBACK_MAP_STYLE = {
  version: 8 as const,
  sources: {},
  layers: [{ id: 'background', type: 'background' as const, paint: { 'background-color': '#eef0f3' } }],
};

// Metres per pixel at zoom 0 on the equator (512 px world).
const METERS_PER_PX_Z0 = 40075016.686 / 512;

/**
 * Circle radius in pixels at zoom 0 for `meters` on the ground at `lat`.
 * The map doubles it per zoom level (CIRCLE_RADIUS_METERS_EXPRESSION).
 */
export function radiusAtZoom0(meters: number, lat: number): number {
  const cos = Math.cos((lat * Math.PI) / 180);
  if (!(meters > 0) || !(cos > 0)) return 0;
  return meters / (METERS_PER_PX_Z0 * cos);
}

/** circle-radius that keeps a feature's `r0` (radiusAtZoom0) true to the ground. */
export const CIRCLE_RADIUS_METERS_EXPRESSION = [
  'interpolate',
  ['exponential', 2],
  ['zoom'],
  0,
  ['get', 'r0'],
  24,
  ['*', ['get', 'r0'], 2 ** 24],
] as const;

/** [lng, lat] as GeoJSON wants it. */
export type LngLat = [number, number];

/**
 * Bounds that show both points. Points closer than ~60 m get a box of at
 * least that size, so the camera does not zoom past street level.
 */
export function boundsAround(a: { lat: number; lng: number }, b: { lat: number; lng: number }): Bounds {
  const MIN_SPAN = 0.0006;
  let west = Math.min(a.lng, b.lng);
  let east = Math.max(a.lng, b.lng);
  let south = Math.min(a.lat, b.lat);
  let north = Math.max(a.lat, b.lat);
  if (east - west < MIN_SPAN) {
    const mid = (east + west) / 2;
    west = mid - MIN_SPAN / 2;
    east = mid + MIN_SPAN / 2;
  }
  if (north - south < MIN_SPAN) {
    const mid = (north + south) / 2;
    south = mid - MIN_SPAN / 2;
    north = mid + MIN_SPAN / 2;
  }
  return [west, south, east, north];
}

/** Ease-out cubic, 0..1 -> 0..1. */
export function easeOutCubic(p: number): number {
  const t = Math.max(0, Math.min(1, p));
  return 1 - Math.pow(1 - t, 3);
}
