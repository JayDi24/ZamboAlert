import { useState, useRef, useEffect, useCallback } from 'react';
import * as Location from 'expo-location';
import { checkRescuerSession, postRescuerLocation, RescuerCoords } from '../services/rescuerLocation';
import {
  Assignment,
  AssignmentRequestError,
  acceptAssignment,
  fetchAssignment,
  markArrived,
} from '../services/assignment';

export function useAnimatedValue(target: number, speed = 0.08) {
  const [val, setVal] = useState(target);
  const ref = useRef(val);
  useEffect(() => {
    ref.current = val;
    let animId: number;
    const tick = () => {
      const diff = target - ref.current;
      if (Math.abs(diff) < 0.1) {
        setVal(target);
        return;
      }
      ref.current += diff * speed;
      setVal(ref.current);
      animId = requestAnimationFrame(tick);
    };
    animId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animId);
  }, [target, speed]);
  return val;
}

/**
 * Watches the device's foreground GPS while `enabled` is true.
 * Returns the latest fix, or null until one arrives (or if permission is denied).
 * `onPermissionDenied` is called at most once per mount.
 */
export function useRescuerGps(enabled: boolean, onPermissionDenied?: () => void) {
  const [coords, setCoords] = useState<RescuerCoords | null>(null);
  const deniedRef = useRef(onPermissionDenied);
  deniedRef.current = onPermissionDenied;
  const deniedNotifiedRef = useRef(false);

  useEffect(() => {
    if (!enabled) {
      setCoords(null);
      return;
    }

    let cancelled = false;
    let subscription: Location.LocationSubscription | null = null;

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (cancelled) return;
        if (status !== 'granted') {
          if (!deniedNotifiedRef.current) {
            deniedNotifiedRef.current = true;
            deniedRef.current?.();
          }
          return;
        }
        const sub = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.High,
            distanceInterval: 5,
            timeInterval: 5000,
          },
          (pos) => {
            if (cancelled) return;
            const { latitude, longitude, accuracy } = pos.coords;
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
            setCoords({
              lat: latitude,
              lng: longitude,
              accuracy: typeof accuracy === 'number' && Number.isFinite(accuracy) ? accuracy : null,
            });
          },
        );
        if (cancelled) {
          sub.remove();
        } else {
          subscription = sub;
        }
      } catch (error) {
        console.warn('Rescuer GPS watch failed', error);
      }
    })();

    return () => {
      cancelled = true;
      subscription?.remove();
      subscription = null;
    };
  }, [enabled]);

  return coords;
}

const LOCATION_SEND_INTERVAL_MS = 10000;
const LOCATION_RESEND_UNCHANGED_MS = 30000;

/**
 * Uploads the rescuer's latest coords to the backend every 10 s while a token and coords exist.
 * Skips a tick when coords are unchanged since the last successful send and that send was < 30 s ago.
 * Never overlaps requests. A token that gets a 401 is not retried (logged once).
 */
export function useRescuerLocationSync(
  token: string | null | undefined,
  coords: RescuerCoords | null,
  onUnauthorized?: () => void,
) {
  const coordsRef = useRef(coords);
  coordsRef.current = coords;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    // Offline sessions carry a locally generated token the backend can never accept.
    if (!token || token.startsWith('offline-')) return;

    let active = true;
    let inFlight = false;
    let tokenRejected = false;
    let noProfileLogged = false;
    let lastSent: { lat: number; lng: number; accuracy: number | null; at: number } | null = null;

    const tick = async () => {
      if (!active || inFlight || tokenRejected) return;
      const current = coordsRef.current;
      if (!current) return;

      const now = Date.now();
      if (
        lastSent &&
        lastSent.lat === current.lat &&
        lastSent.lng === current.lng &&
        lastSent.accuracy === current.accuracy &&
        now - lastSent.at < LOCATION_RESEND_UNCHANGED_MS
      ) {
        return;
      }

      inFlight = true;
      try {
        const result = await postRescuerLocation(token, current);
        if (!active) return;
        if (result === 'ok') {
          lastSent = { ...current, at: Date.now() };
        } else if (result === 'unauthorized') {
          tokenRejected = true;
          console.warn('Rescuer location upload rejected (401); session token not accepted. Not retrying for this session.');
          onUnauthorizedRef.current?.();
        } else if (result === 'no_profile') {
          // Throttle retries to the unchanged-resend window instead of every tick.
          lastSent = { ...current, at: Date.now() };
          if (!noProfileLogged) {
            noProfileLogged = true;
            console.warn('Rescuer location upload: no rescuer profile for this account (404).');
          }
        }
      } catch (error) {
        console.warn('Rescuer location upload failed', error);
      } finally {
        inFlight = false;
      }
    };

    void tick();
    const timer = setInterval(() => {
      void tick();
    }, LOCATION_SEND_INTERVAL_MS);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token]);
}

const SESSION_CHECK_INTERVAL_MS = 30000;

/**
 * Checks every 30 s (and once on start) that the rescuer account still exists
 * and is approved. Calls `onRevoked` once with the server's message when the
 * backend answers 401 (account deleted, un-approved, or token expired).
 * Offline or server errors are ignored, so a weak signal never signs anyone out.
 */
export function useRescuerSessionGuard(
  token: string | null | undefined,
  onRevoked: (message: string) => void,
) {
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;

  useEffect(() => {
    // Offline sessions carry a locally generated token the backend can never accept.
    if (!token || token.startsWith('offline-')) return;

    let active = true;
    let inFlight = false;
    let revoked = false;

    const tick = async () => {
      if (!active || inFlight || revoked) return;
      inFlight = true;
      try {
        const result = await checkRescuerSession(token);
        if (active && result.status === 'revoked') {
          revoked = true;
          onRevokedRef.current(result.message);
        }
      } finally {
        inFlight = false;
      }
    };

    void tick();
    const timer = setInterval(() => {
      void tick();
    }, SESSION_CHECK_INTERVAL_MS);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token]);
}

const ASSIGNMENT_POLL_INTERVAL_MS = 10000;

export type AssignmentAction = 'accept' | 'arrived';

function assignmentKey(a: Assignment | null): string | null {
  return a ? `${a.targetType}:${a.targetId}` : null;
}

/**
 * Polls GET /api/rescuers/me/assignment every 10 s (and once on start) while a
 * real rescuer token exists. Calls `onNew` when the target changes (including
 * from none) and `onClosed` when an assignment disappears. A 401 stops polling
 * for this token (logged once) and calls `onUnauthorized`.
 * `runAction` performs Accept / Arrived; errors are passed to `onActionError`
 * with the server's message.
 */
export function useRescuerAssignment(
  token: string | null | undefined,
  handlers: {
    onNew?: (assignment: Assignment) => void;
    onClosed?: () => void;
    onUnauthorized?: () => void;
    onActionError?: (message: string) => void;
  },
) {
  const [assignment, setAssignment] = useState<Assignment | null>(null);
  const [pendingAction, setPendingAction] = useState<AssignmentAction | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  // undefined = nothing fetched yet for this token, so the first answer can still
  // announce an existing assignment without a spurious "closed".
  const lastKeyRef = useRef<string | null | undefined>(undefined);

  const applyAssignment = useCallback((next: Assignment | null) => {
    const prevKey = lastKeyRef.current;
    const nextKey = assignmentKey(next);
    lastKeyRef.current = nextKey;
    setAssignment(next);
    if (next && nextKey !== prevKey) {
      handlersRef.current.onNew?.(next);
    } else if (!next && prevKey) {
      handlersRef.current.onClosed?.();
    }
  }, []);

  useEffect(() => {
    lastKeyRef.current = undefined;
    setAssignment(null);
    // Offline sessions carry a locally generated token the backend can never accept.
    if (!token || token.startsWith('offline-')) return;

    let active = true;
    let inFlight = false;
    let tokenRejected = false;

    const tick = async () => {
      if (!active || inFlight || tokenRejected) return;
      inFlight = true;
      try {
        const next = await fetchAssignment(token);
        if (active) applyAssignment(next);
      } catch (error) {
        if (!active) return;
        if (error instanceof AssignmentRequestError && error.status === 401) {
          tokenRejected = true;
          console.warn('Assignment check rejected (401); session token not accepted. Not retrying for this session.');
          handlersRef.current.onUnauthorized?.();
        }
        // Offline or server errors: keep the last known assignment; next tick retries.
      } finally {
        inFlight = false;
      }
    };

    void tick();
    const timer = setInterval(() => {
      void tick();
    }, ASSIGNMENT_POLL_INTERVAL_MS);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token, applyAssignment]);

  const runAction = useCallback(
    async (action: AssignmentAction) => {
      if (!token || token.startsWith('offline-') || pendingAction) return;
      setPendingAction(action);
      try {
        const next = action === 'accept' ? await acceptAssignment(token) : await markArrived(token);
        applyAssignment(next);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Request failed.';
        handlersRef.current.onActionError?.(message);
      } finally {
        setPendingAction(null);
      }
    },
    [token, pendingAction, applyAssignment],
  );

  return { assignment, pendingAction, runAction };
}
