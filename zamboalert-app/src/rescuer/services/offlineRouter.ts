// Offline road routes for the rescuer map: loads the street graph bundled in
// the JS (walkGraphData.ts, packed from assets/walk-graph.bin) once, lazily,
// and routes on it with no network (walkGraph.ts).
//
// Loading is slow on a phone (Hermes has no JIT; on a PC with V8's JIT turned
// off: ~0.4 s base64 + ~0.5 s decodeWalkGraph), so it runs once per app
// process: start it with `preloadWalkGraph()` after the first screen is up;
// until it is done `getWalkGraphSync()` / `offlineRoute()` give null and the
// map uses the online router or a straight line. The base64 text is decoded
// in slices with a pause between them so the UI keeps responding; the final
// decodeWalkGraph call is one block.
//
// No React Native imports (tests load it), but it holds module state.

import { base64DecodedLength, base64QuadCount, decodeBase64Range } from './base64Bytes';
import { type LatLng, type ParsedRoute, type RoutePoint, WALKING_SPEED_MPS, isValidLatLng } from './navigation';
import { WalkGraph, decodeWalkGraph } from './walkGraph';
import { WALK_GRAPH_BASE64 } from './walkGraphData';

/**
 * ODbL attribution for the bundled street graph (OpenStreetMap data), shown
 * on the map card while an offline route is drawn.
 */
export const OFFLINE_ROUTE_CREDIT = 'Offline road routes use data © OpenStreetMap contributors (ODbL)';

/** Failed loads before giving up for the rest of the app process. */
export const WALK_GRAPH_MAX_TRIES = 2;
/** 4-character base64 groups decoded between pauses (48 KB of bytes, ~20 ms on a PC without JIT). */
const DECODE_SLICE_QUADS = 16_384;

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** base64 text -> bytes, a slice at a time with a pause in between. */
export async function decodeBase64Sliced(text: string, sliceQuads: number = DECODE_SLICE_QUADS): Promise<Uint8Array> {
  const out = new Uint8Array(base64DecodedLength(text));
  const quads = base64QuadCount(text);
  const step = Math.max(1, Math.floor(sliceQuads));
  for (let q = 0; q < quads; q += step) {
    if (q > 0) await pause();
    decodeBase64Range(text, out, q, q + step);
  }
  return out;
}

/** The graph bundled in the app (walkGraphData.ts). Throws on a bad copy. */
export async function loadBundledWalkGraph(): Promise<WalkGraph> {
  const bytes = await decodeBase64Sliced(WALK_GRAPH_BASE64);
  await pause();
  return decodeWalkGraph(bytes);
}

export interface OfflineRouter {
  /** Loads the graph once; resolves when loaded or failed, never rejects. */
  preload(): Promise<void>;
  /** The loaded graph, or null (not loaded yet, or failed). */
  getGraph(): WalkGraph | null;
  /** A walking route along the streets, or null (not loaded, no street near, no path, any error). */
  route(from: LatLng, to: LatLng): ParsedRoute | null;
}

/**
 * An offline router around `load`. `preload` is idempotent (one load at a
 * time; done after a success), logs the first failure only, and stops trying
 * after WALK_GRAPH_MAX_TRIES failures.
 */
export function createOfflineRouter(
  load: () => Promise<WalkGraph>,
  log: (message: string) => void = (message) => console.warn(message),
): OfflineRouter {
  let graph: WalkGraph | null = null;
  let loading: Promise<void> | null = null;
  let failures = 0;

  const preload = (): Promise<void> => {
    if (graph || failures >= WALK_GRAPH_MAX_TRIES) return Promise.resolve();
    if (loading) return loading;
    loading = (async () => {
      try {
        graph = await load();
      } catch (error) {
        failures += 1;
        if (failures === 1) {
          const why = error instanceof Error ? error.message : String(error);
          try {
            log(`[offlineRouter] offline street graph failed to load: ${why}`);
          } catch {
            // Logging must never break loading.
          }
        }
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  const route = (from: LatLng, to: LatLng): ParsedRoute | null => {
    const g = graph;
    if (!g || !isValidLatLng(from) || !isValidLatLng(to)) return null;
    try {
      const found = g.route({ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng });
      if (!found || !Array.isArray(found.coords) || found.coords.length < 2) return null;
      if (!Number.isFinite(found.distanceM) || found.distanceM < 0) return null;
      const coords: RoutePoint[] = found.coords.map((p) => [p[0], p[1]]);
      return { coords, distanceM: found.distanceM, durationS: found.distanceM / WALKING_SPEED_MPS };
    } catch {
      // A bug in the engine must never take the map down: no offline route.
      return null;
    }
  };

  return { preload, getGraph: () => graph, route };
}

const bundled = createOfflineRouter(loadBundledWalkGraph);

/** Starts loading the bundled street graph (once); never rejects. */
export function preloadWalkGraph(): Promise<void> {
  return bundled.preload();
}

/** The bundled street graph if already loaded, else null. */
export function getWalkGraphSync(): WalkGraph | null {
  return bundled.getGraph();
}

/** Offline walking route on the bundled graph, or null (not loaded yet, no street within 200 m, no path). */
export function offlineRoute(from: LatLng, to: LatLng): ParsedRoute | null {
  return bundled.route(from, to);
}
