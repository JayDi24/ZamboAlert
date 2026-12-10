import { useCallback, useEffect, useRef, useState } from 'react';
import { Vibration } from 'react-native';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';
import type { RescuerCoords } from '../services/rescuerLocation';
import {
  LatLng,
  OFF_ROUTE_M,
  ParsedRoute,
  RoutePoint,
  bearingDeg,
  compassLabel,
  distanceM,
  distanceToPolylineM,
  hasArrived,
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
// How long the "You have arrived" banner stays up.
const ARRIVED_BANNER_MS = 8_000;

/** Where the rescuer is navigating to. A new `session` starts a new navigation. */
export interface NavigationTarget {
  session: number;
  /** Map pin (victim / SOS id) whose position this follows; null for none. */
  victimId: string | null;
  /** `assignmentKey()` of the assignment this target is, if any. */
  assignmentKey: string | null;
  lat: number;
  lng: number;
  label: string;
  situation: string | null;
}

/** What the map page draws (sent in the `update` message). */
export interface NavigationMapState {
  id: number;
  target: { lat: number; lng: number; label: string };
  route: RoutePoint[] | null;
  mode: 'road' | 'straight';
  follow: boolean;
}

/** What the map's navigation card shows. */
export interface RescuerNavigationView {
  map: NavigationMapState;
  targetName: string;
  situation: string | null;
  mode: 'road' | 'straight';
  /** Metres still to go; null until the rescuer has a GPS fix. */
  remainingM: number | null;
  etaS: number | null;
  /** Compass direction to the target (straight mode only), e.g. "NE". */
  headingHint: string | null;
  follow: boolean;
  /** True for a few seconds after the rescuer first gets close. */
  arrivedBanner: boolean;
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
 * Turn-by-turn-lite for the rescuer map. Given the rescuer's GPS and a target,
 * asks OSRM for a road route (online), re-asks per `shouldReroute`, and falls
 * back to a straight line when there is no route (offline or any failure).
 * Only one route request is ever in flight; nothing here blocks the UI.
 * Also tracks map follow mode and buzzes once on arrival.
 */
export function useRescuerNavigation(
  position: RescuerCoords | null,
  target: NavigationTarget | null,
): {
  view: RescuerNavigationView | null;
  setFollow: (follow: boolean) => void;
} {
  const [route, setRoute] = useState<RouteState | null>(null);
  const [follow, setFollowState] = useState(true);
  const [arrivedBanner, setArrivedBanner] = useState(false);

  const positionRef = useRef(position);
  positionRef.current = position;
  const targetRef = useRef(target);
  targetRef.current = target;
  const routeRef = useRef<RouteState | null>(null);
  const lastAttemptRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const arrivedSessionRef = useRef<number | null>(null);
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
        // Navigation stopped or switched target while this was in flight.
        if (latest) maybeReroute();
        return;
      }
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

  // A new navigation (or none): forget the old route, follow the dot again.
  useEffect(() => {
    applyRoute(null);
    lastAttemptRef.current = null;
    setFollowState(true);
    setArrivedBanner(false);
    arrivedSessionRef.current = null;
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

  const straightM =
    target && position && isValidLatLng(position) ? distanceM(position, target) : null;

  // Arrival: buzz and show the banner once per navigation; never auto-stop.
  useEffect(() => {
    if (session === null || straightM === null) return;
    if (arrivedSessionRef.current === session) return;
    if (!hasArrived(straightM, position?.accuracy ?? null)) return;
    arrivedSessionRef.current = session;
    setArrivedBanner(true);
    Vibration.vibrate(400);
  }, [session, straightM, position?.accuracy]);

  useEffect(() => {
    if (!arrivedBanner) return;
    const timer = setTimeout(() => setArrivedBanner(false), ARRIVED_BANNER_MS);
    return () => clearTimeout(timer);
  }, [arrivedBanner]);

  const setFollow = useCallback((next: boolean) => setFollowState(next), []);

  if (!target) return { view: null, setFollow };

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
  const headingHint =
    mode === 'straight' && position && straightM !== null && straightM > 0
      ? compassLabel(bearingDeg(position, target))
      : null;

  return {
    view: {
      map: {
        id: target.session,
        target: { lat: target.lat, lng: target.lng, label: target.label },
        route: activeRoute ? activeRoute.coords : null,
        mode,
        follow,
      },
      targetName: target.label,
      situation: target.situation,
      mode,
      remainingM,
      etaS,
      headingHint,
      follow,
      arrivedBanner,
    },
    setFollow,
  };
}
