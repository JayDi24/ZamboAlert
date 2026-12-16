import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';
import type { RescuerCoords } from '../services/rescuerLocation';
import { offlineRoute, preloadWalkGraph } from '../services/offlineRouter';
import {
  LatLng,
  OFF_ROUTE_M,
  ParsedRoute,
  RoutePoint,
  distanceM,
  distanceToPolylineM,
  isDirectRange,
  isValidLatLng,
  offRouteThresholdM,
  osrmRouteUrl,
  parseOsrmRoute,
  remainingRoadM,
  scaledRouteEtaS,
  shouldRecomputeOfflineRoute,
  shouldReroute,
  straightEtaS,
  walkRouteUrl,
  withWalkingEta,
} from '../services/navigation';

const ROUTE_TIMEOUT_MS = 6_000;
// Re-check the route rules this often even when no new fix arrives.
const ROUTE_CHECK_INTERVAL_MS = 2_000;

/** Where the route goes. A new `session` is a new selection (fit the map once). */
export interface SosRouteTarget {
  session: number;
  lat: number;
  lng: number;
  /** When the target's position was fixed (ms); unknown when absent. */
  fixAt?: number | null;
}

/** The route to the selected SOS, for the map and its card. */
export interface SosRouteView {
  /** Changes with each new selection; the map fits rescuer + target once per id. */
  id: number;
  target: LatLng;
  /** Road route as [lat, lng] points; null for the direct or straight line. */
  route: RoutePoint[] | null;
  /**
   * Where the road route came from: online (a routing server, knows recent
   * map edits) or offline (the street graph bundled in the app); null for
   * the direct or straight line.
   */
  source: 'online' | 'offline' | null;
  /**
   * road: along `route`; direct: solid straight line, close to the target
   * (under 60 m, back to road above 90 m); straight: dashed, no road route
   * (offline or none found).
   */
  mode: 'road' | 'direct' | 'straight';
  /** True while the first road route is still being asked for. */
  pending: boolean;
  /** Metres still to go; null until the rescuer has a GPS fix. */
  remainingM: number | null;
  etaS: number | null;
  /** When the target's position was fixed (ms), or null when unknown. */
  fixAt: number | null;
}

interface RouteState {
  session: number;
  coords: RoutePoint[];
  distanceM: number;
  durationS: number;
  fetchedAt: number;
  /** Where the target was when this route was drawn. */
  target: LatLng;
  /** online: from a routing server; offline: computed on the phone. */
  source: 'online' | 'offline';
}

/** Asks one router for a route; null when it gives none (offline, timeout, bad answer). */
async function fetchRoute(url: string): Promise<ParsedRoute | null> {
  try {
    const response = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, ROUTE_TIMEOUT_MS);
    return response.ok ? parseOsrmRoute(await response.json().catch(() => null)) : null;
  } catch {
    return null;
  }
}

/**
 * Route from the rescuer to the selected SOS. Online it asks the walking
 * router for a road route (the OSRM driving demo only if that fails, with a
 * walking ETA), re-asks per `shouldReroute`, and falls back to a straight line
 * when there is no route (offline or any failure). Within 60 m of the target
 * (until farther than 90 m again) it asks for nothing and draws a direct line.
 * Only one request is ever in flight; nothing here blocks the UI or moves the map.
 *
 * Offline street graph (offlineRouter.ts), once loaded: a road route is
 * computed on the phone at once (a few ms, no network) and shown until an
 * online answer replaces it; a failed online request keeps it. While the
 * route shown is an offline one it is recomputed locally for any
 * `rerouteReason` (at most every 3 s), and online requests keep being made
 * every 15 s as when there is no route. Straight line only when the graph
 * gives no route either (no street within 200 m, no connected path).
 */
export function useSosRoute(position: RescuerCoords | null, target: SosRouteTarget | null): SosRouteView | null {
  const [route, setRoute] = useState<RouteState | null>(null);
  const [triedSession, setTriedSession] = useState<number | null>(null);

  const positionRef = useRef(position);
  positionRef.current = position;
  const targetRef = useRef(target);
  targetRef.current = target;
  const routeRef = useRef<RouteState | null>(null);
  const lastAttemptRef = useRef<number | null>(null);
  // Last offline (on-phone) route computation, for the 3 s spacing.
  const lastLocalRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // Direct-line mode (close to the target) for the current selection.
  const directRef = useRef<{ session: number | null; direct: boolean }>({ session: null, direct: false });

  const session = target ? target.session : null;

  const applyRoute = useCallback((next: RouteState | null) => {
    routeRef.current = next;
    setRoute(next);
  }, []);

  // Close-range check with hysteresis; the same answer for the same inputs.
  const updateDirect = useCallback((pos: LatLng | null, t: SosRouteTarget): boolean => {
    const was = directRef.current.session === t.session ? directRef.current.direct : false;
    const straight = pos && isValidLatLng(pos) ? distanceM(pos, t) : null;
    const direct = isDirectRange(straight, was);
    directRef.current = { session: t.session, direct };
    return direct;
  }, []);

  // Offline road route on the phone; null when the graph is not loaded yet
  // or gives none. Never throws (offlineRoute catches engine errors).
  const computeOffline = useCallback((session: number, from: LatLng, to: LatLng): RouteState | null => {
    lastLocalRef.current = Date.now();
    const local = offlineRoute(from, to);
    if (!local) {
      // Not loaded (still loading, or this screen came up first): start it.
      void preloadWalkGraph();
      return null;
    }
    return { session, ...local, fetchedAt: Date.now(), target: to, source: 'offline' };
  }, []);

  const maybeReroute = useCallback(() => {
    const t = targetRef.current;
    const pos = positionRef.current;
    if (!t || !pos) return;
    // Close to the target: a direct line, no road route asked for.
    if (updateDirect(pos, t)) return;
    let current = routeRef.current && routeRef.current.session === t.session ? routeRef.current : null;
    const now = Date.now();

    // No route yet, or an offline one: redo it on the phone when it no longer
    // fits (cheap, no network; also while an online request is in flight).
    if (
      (!current || current.source === 'offline') &&
      shouldRecomputeOfflineRoute({
        now,
        lastAttemptAt: lastLocalRef.current,
        position: pos,
        route: current,
        target: t,
        accuracy: pos.accuracy,
      })
    ) {
      const local = computeOffline(t.session, { lat: pos.lat, lng: pos.lng }, { lat: t.lat, lng: t.lng });
      if (local) {
        applyRoute(local);
        current = local;
      }
    }

    if (inFlightRef.current) return;
    if (
      !shouldReroute({
        now,
        lastAttemptAt: lastAttemptRef.current,
        position: pos,
        // An offline route does not stop the online request (same 15 s
        // spacing as with no route): the server knows newer map edits.
        route: current && current.source === 'online' ? current : null,
        target: t,
        accuracy: pos.accuracy,
      })
    ) {
      return;
    }

    const requestSession = t.session;
    const from = { lat: pos.lat, lng: pos.lng };
    const to = { lat: t.lat, lng: t.lng };
    lastAttemptRef.current = now;
    inFlightRef.current = true;

    void (async () => {
      let parsed: ParsedRoute | null = null;
      try {
        // Walking router first; the driving demo only if it gives nothing,
        // timed at walking pace (never a car ETA).
        parsed = await fetchRoute(walkRouteUrl(from, to));
        if (!parsed) {
          const driving = await fetchRoute(osrmRouteUrl(from, to));
          parsed = driving ? withWalkingEta(driving) : null;
        }
      } catch {
        // Offline, timeout or a bad answer: straight line below.
      } finally {
        inFlightRef.current = false;
      }
      if (!mountedRef.current) return;
      const latest = targetRef.current;
      if (!latest || latest.session !== requestSession) {
        // Selection cleared or changed while this was in flight.
        if (latest) maybeReroute();
        return;
      }
      setTriedSession(requestSession);
      if (parsed) {
        applyRoute({ session: requestSession, ...parsed, fetchedAt: Date.now(), target: to, source: 'online' });
        return;
      }
      // Keep a road route already drawn while it still fits (rescuer on it,
      // target not moved), e.g. when the signal drops mid-way; else go straight.
      const kept = routeRef.current;
      const here = positionRef.current;
      // An offline route stays: it is redone on the phone when it stops fitting.
      if (kept && kept.session === requestSession && kept.source === 'offline') return;
      const stillFits =
        kept &&
        kept.session === requestSession &&
        here &&
        distanceToPolylineM(here, kept.coords) <= offRouteThresholdM(here.accuracy) &&
        distanceM(kept.target, { lat: latest.lat, lng: latest.lng }) <= OFF_ROUTE_M;
      if (stillFits) return;
      // The online route no longer fits: the offline graph's route, else straight.
      const local = here
        ? computeOffline(requestSession, { lat: here.lat, lng: here.lng }, { lat: latest.lat, lng: latest.lng })
        : null;
      applyRoute(local);
    })();
  }, [applyRoute, computeOffline, updateDirect]);

  // A new selection (or none): forget the old route.
  useEffect(() => {
    applyRoute(null);
    lastAttemptRef.current = null;
    lastLocalRef.current = null;
    setTriedSession(null);
    if (session === null) return;
    maybeReroute();
    const timer = setInterval(maybeReroute, ROUTE_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [session, applyRoute, maybeReroute]);

  // Each new fix or target move may call for a new route.
  useEffect(() => {
    if (session !== null) maybeReroute();
  }, [session, position?.lat, position?.lng, target?.lat, target?.lng, maybeReroute]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!target) return null;

  const straightM = position && isValidLatLng(position) ? distanceM(position, target) : null;
  const direct = updateDirect(position, target);
  const activeRoute = !direct && route && route.session === target.session ? route : null;
  const mode: SosRouteView['mode'] = direct ? 'direct' : activeRoute ? 'road' : 'straight';
  let remainingM: number | null = null;
  let etaS: number | null = null;
  if (position && straightM !== null) {
    if (activeRoute) {
      remainingM = remainingRoadM(position, activeRoute.coords, target) ?? straightM;
      etaS = scaledRouteEtaS(remainingM, activeRoute.distanceM, activeRoute.durationS);
    } else {
      remainingM = straightM;
      etaS = straightEtaS(straightM);
    }
  }

  return {
    id: target.session,
    target: { lat: target.lat, lng: target.lng },
    route: activeRoute ? activeRoute.coords : null,
    source: activeRoute ? activeRoute.source : null,
    mode,
    pending: mode === 'straight' && straightM !== null && triedSession !== target.session,
    remainingM,
    etaS,
    fixAt: typeof target.fixAt === 'number' && Number.isFinite(target.fixAt) ? target.fixAt : null,
  };
}
