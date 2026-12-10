import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';
import type { RescuerCoords } from '../services/rescuerLocation';
import {
  LatLng,
  OFF_ROUTE_M,
  ParsedRoute,
  RoutePoint,
  distanceM,
  distanceToPolylineM,
  isValidLatLng,
  osrmRouteUrl,
  parseOsrmRoute,
  remainingRoadM,
  scaledRouteEtaS,
  shouldReroute,
  straightEtaS,
} from '../services/navigation';

const ROUTE_TIMEOUT_MS = 6_000;
// Re-check the route rules this often even when no new fix arrives.
const ROUTE_CHECK_INTERVAL_MS = 2_000;

/** Where the route goes. A new `session` is a new selection (fit the map once). */
export interface SosRouteTarget {
  session: number;
  lat: number;
  lng: number;
}

/** The route to the selected SOS, for the map and its card. */
export interface SosRouteView {
  /** Changes with each new selection; the map fits rescuer + target once per id. */
  id: number;
  target: LatLng;
  /** Road route as [lat, lng] points; null for the straight line. */
  route: RoutePoint[] | null;
  mode: 'road' | 'straight';
  /** True while the first road route is still being asked for. */
  pending: boolean;
  /** Metres still to go; null until the rescuer has a GPS fix. */
  remainingM: number | null;
  etaS: number | null;
}

interface RouteState {
  session: number;
  coords: RoutePoint[];
  distanceM: number;
  durationS: number;
  fetchedAt: number;
  /** Where the target was when this route was drawn. */
  target: LatLng;
}

/**
 * Route from the rescuer to the selected SOS. Online it asks OSRM for a road
 * route, re-asks per `shouldReroute`, and falls back to a straight line when
 * there is no route (offline or any failure). Only one request is ever in
 * flight; nothing here blocks the UI or moves the map.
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
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const session = target ? target.session : null;

  const applyRoute = useCallback((next: RouteState | null) => {
    routeRef.current = next;
    setRoute(next);
  }, []);

  const maybeReroute = useCallback(() => {
    const t = targetRef.current;
    const pos = positionRef.current;
    if (!t || !pos || inFlightRef.current) return;
    const current = routeRef.current && routeRef.current.session === t.session ? routeRef.current : null;
    const now = Date.now();
    if (!shouldReroute({ now, lastAttemptAt: lastAttemptRef.current, position: pos, route: current, target: t })) {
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
        const response = await fetchWithTimeout(
          osrmRouteUrl(from, to),
          { headers: { Accept: 'application/json' } },
          ROUTE_TIMEOUT_MS,
        );
        if (response.ok) parsed = parseOsrmRoute(await response.json().catch(() => null));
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
        applyRoute({ session: requestSession, ...parsed, fetchedAt: Date.now(), target: to });
        return;
      }
      // Keep a road route already drawn while it still fits (rescuer on it,
      // target not moved), e.g. when the signal drops mid-way; else go straight.
      const kept = routeRef.current;
      const here = positionRef.current;
      const stillFits =
        kept &&
        kept.session === requestSession &&
        here &&
        distanceToPolylineM(here, kept.coords) <= OFF_ROUTE_M &&
        distanceM(kept.target, { lat: latest.lat, lng: latest.lng }) <= OFF_ROUTE_M;
      if (!stillFits) applyRoute(null);
    })();
  }, [applyRoute]);

  // A new selection (or none): forget the old route.
  useEffect(() => {
    applyRoute(null);
    lastAttemptRef.current = null;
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
  const activeRoute = route && route.session === target.session ? route : null;
  const mode: 'road' | 'straight' = activeRoute ? 'road' : 'straight';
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
    mode,
    pending: !activeRoute && straightM !== null && triedSession !== target.session,
    remainingM,
    etaS,
  };
}
