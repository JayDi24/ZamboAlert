import { useState, useRef, useEffect, useCallback } from 'react';
import { AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import { onPermissionsChanged } from '../../services/devicePermissions';
import {
  GpsMode,
  GpsPosition,
  LOCATION_CHECK_INTERVAL_MS,
  RescuerCoords,
  RescuerGpsWatch,
  checkRescuerSession,
  createRescuerGpsWatch,
  locationUploadDecision,
  postRescuerLocation,
  normalizeTargetSosId,
  uploadFixFrom,
} from '../services/rescuerLocation';
import { FilterFix, acceptFix } from '../services/fixFilter';
import { LAST_KNOWN_MAX_AGE_MS } from '../../services/phoneLocation';
import {
  HEADING_MIN_MOVE_M,
  HeadingInput,
  compassNeedsCalibration,
  distanceM,
  pickHeading,
  smoothHeading,
} from '../services/navigation';
import { rescuerHeading } from '../services/headingStore';
import {
  Assignment,
  AssignmentRequestError,
  acceptAssignment,
  fetchAssignment,
  isNetworkError,
  markArrived,
} from '../services/assignment';
import {
  AssignmentAction,
  QueuedAssignmentAction,
  SavedAssignmentState,
  assignmentKey,
  parseSavedAssignmentState,
  queueAction,
  replayDecision,
  withLocalStatus,
} from '../services/assignmentQueue';
import { storeKeyFor } from '../services/logOutbox';
import { loadJson, removeJson, saveJson } from '../../services/localStore';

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

// Compass readings arrive many times a second: after smoothing, the cone is
// told about a change only when it turned this much, and not more often than
// this (about 12 times a second).
const COMPASS_MIN_CHANGE_DEG = 2;
const COMPASS_MIN_INTERVAL_MS = 80;
// The phone must call its compass rough this long before the map asks for a
// figure 8, so one bad reading does not flash the hint.
const COMPASS_CALIBRATION_HINT_MS = 2000;

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function angleDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// How often the GPS watch is checked: started again after a failure (Location
// was off, a prompt was refused or lost), and while no fresh fix has come in,
// the phone's cached position is read again.
const GPS_RETRY_MS = 10000;

function watchOptions(mode: GpsMode): Location.LocationOptions {
  return mode === 'navigating'
    ? { accuracy: Location.Accuracy.BestForNavigation, distanceInterval: 0, timeInterval: 1000 }
    : // No distance filter: a phone standing still must keep getting fixes, or
      // its last one would age past the upload limit and the rescuer drop offline.
      { accuracy: Location.Accuracy.High, distanceInterval: 0, timeInterval: 2000 };
}

function toGpsPosition(pos: Location.LocationObject): GpsPosition | null {
  const { latitude, longitude, accuracy, heading, speed } = pos.coords;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    lat: latitude,
    lng: longitude,
    accuracy: finiteOrNull(accuracy),
    heading: finiteOrNull(heading),
    speed: finiteOrNull(speed),
    timestamp: finiteOrNull(pos.timestamp) ?? Date.now(),
  };
}

/**
 * Watches the device's foreground GPS while `enabled` is true.
 * Returns the latest position, or null until one is known (or if permission is denied).
 * Until the first fresh fix it returns the phone's cached position (at most
 * 30 min old), since a first fix indoors or with no internet can take minutes.
 * That position has no `receivedAt`, so it is never uploaded.
 * Fresh fixes pass `acceptFix` (no poor-accuracy fixes right after a good one,
 * no jumps, nothing older than the last fix); a live fix carries `receivedAt`.
 * A watch that could not start is tried again every 10 s and when the app
 * comes back to the front (Location turned on, permission granted in Settings).
 * `onPermissionDenied` is called at most once per mount.
 * While `navigating` or `mapShown`, fixes come faster and more precise
 * (BestForNavigation, every 1 s; otherwise High, every 2 s) and the compass
 * runs: like the Google Maps beam, it gives the heading at any speed. Its
 * smoothed readings go to `rescuerHeading` (the map cone, ~12 times a second);
 * the returned coords take the heading at each fix only, so the screen
 * re-renders once a fix. The compass stops while the app is in the background.
 */
export function useRescuerGps(
  enabled: boolean,
  onPermissionDenied?: () => void,
  navigating = false,
  mapShown = false,
) {
  const [coords, setCoords] = useState<RescuerCoords | null>(null);
  const deniedRef = useRef(onPermissionDenied);
  deniedRef.current = onPermissionDenied;
  const deniedNotifiedRef = useRef(false);
  // Fast, precise fixes and the compass: on the way to a target, or while the map is on the screen.
  const precise = navigating || mapShown;
  const navigatingRef = useRef(precise);
  navigatingRef.current = precise;
  const watchRef = useRef<RescuerGpsWatch | null>(null);
  // Latest fix, the fix the last movement bearing was measured from, the
  // heading shown, and the latest smoothed compass reading (null while the compass is off).
  const coordsRef = useRef<RescuerCoords | null>(null);
  const fixRef = useRef<HeadingInput['fix'] | null>(null);
  const anchorRef = useRef<{ lat: number; lng: number } | null>(null);
  const headingRef = useRef<number | null>(null);
  const compassRef = useRef<number | null>(null);
  const compassAppliedAtRef = useRef(0);
  // The last fresh fix the filter accepted.
  const acceptedRef = useRef<FilterFix | null>(null);

  useEffect(() => {
    acceptedRef.current = null;
    if (!enabled) {
      coordsRef.current = null;
      fixRef.current = null;
      anchorRef.current = null;
      headingRef.current = null;
      rescuerHeading.reset();
      setCoords(null);
      return;
    }

    const applyPosition = (pos: GpsPosition, fresh: boolean) => {
      if (!fresh) {
        // The phone's cached position, shown until the first fix: its heading
        // and speed may be old, and it does not anchor the movement bearing.
        // No receivedAt: it is never uploaded.
        const cached: RescuerCoords = {
          lat: pos.lat,
          lng: pos.lng,
          accuracy: pos.accuracy,
          heading: headingRef.current,
          speed: null,
        };
        coordsRef.current = cached;
        setCoords(cached);
        return;
      }
      const candidate: FilterFix = { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, timestamp: pos.timestamp };
      if (!acceptFix(acceptedRef.current, candidate)) return;
      acceptedRef.current = candidate;
      const fix = { lat: pos.lat, lng: pos.lng, heading: pos.heading, speed: pos.speed };
      fixRef.current = fix;
      const anchor = anchorRef.current;
      // compassRef is null whenever the compass is not running.
      const nextHeading = pickHeading({
        fix,
        lastFix: anchor,
        compass: compassRef.current,
        previous: headingRef.current,
      });
      if (!anchor || distanceM(anchor, fix) >= HEADING_MIN_MOVE_M) {
        anchorRef.current = { lat: pos.lat, lng: pos.lng };
      }
      headingRef.current = nextHeading;
      rescuerHeading.setHeading(nextHeading);
      const next: RescuerCoords = {
        lat: pos.lat,
        lng: pos.lng,
        accuracy: pos.accuracy,
        heading: nextHeading,
        speed: pos.speed,
        receivedAt: Date.now(),
      };
      coordsRef.current = next;
      setCoords(next);
    };

    let warned = false;
    const watch = createRescuerGpsWatch(
      {
        getPermission: async () => {
          const permission = await Location.getForegroundPermissionsAsync();
          return { granted: permission.status === 'granted', canAskAgain: permission.canAskAgain };
        },
        // Never shows the system prompt: the first-run setup and the warning
        // banner ask. A rescuer who skipped is not asked again here; a later
        // grant is picked up by the retry timer or the change notice below.
        requestPermission: async () => ({
          granted: (await Location.getForegroundPermissionsAsync()).status === 'granted',
        }),
        servicesEnabled: () => Location.hasServicesEnabledAsync(),
        lastKnown: async () => {
          const pos = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_MAX_AGE_MS });
          return pos ? toGpsPosition(pos) : null;
        },
        watch: (mode, allowSettingsDialog, onFix) =>
          Location.watchPositionAsync(
            { ...watchOptions(mode), mayShowUserSettingsDialog: allowSettingsDialog },
            (pos) => {
              const fix = toGpsPosition(pos);
              if (fix) onFix(fix);
            },
          ),
      },
      {
        onPosition: applyPosition,
        onDenied: () => {
          if (deniedNotifiedRef.current) return;
          deniedNotifiedRef.current = true;
          deniedRef.current?.();
        },
        onError: (error) => {
          if (warned) return;
          warned = true;
          console.warn('Rescuer GPS watch failed; trying again every 10 s', error);
        },
      },
      navigatingRef.current ? 'navigating' : 'normal',
    );
    watchRef.current = watch;
    void watch.start();
    const timer = setInterval(() => {
      void watch.start();
    }, GPS_RETRY_MS);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void watch.start();
    });
    const stopPermissionSub = onPermissionsChanged(() => void watch.start());

    return () => {
      clearInterval(timer);
      appStateSub.remove();
      stopPermissionSub();
      watch.stop();
      if (watchRef.current === watch) watchRef.current = null;
    };
  }, [enabled]);

  // Navigation or the map on the screen asks for faster fixes; the position shown is kept meanwhile.
  useEffect(() => {
    watchRef.current?.setMode(precise ? 'navigating' : 'normal');
  }, [precise]);

  // Compass: while navigating or while the map is on the screen, and only with
  // the app in front. Its smoothed heading wins at any speed (pickHeading).
  useEffect(() => {
    compassRef.current = null;
    if (!enabled || !precise || Platform.OS === 'web') return;

    let cancelled = false;
    let subscription: Location.LocationSubscription | null = null;
    let starting = false;
    // Smoothed reading, and since when the phone has called its compass rough.
    let smoothed: number | null = null;
    let roughSince: number | null = null;

    const stop = () => {
      subscription?.remove();
      subscription = null;
      compassRef.current = null;
      smoothed = null;
      roughSince = null;
      rescuerHeading.setNeedsCalibration(false);
    };

    const start = async () => {
      if (cancelled || subscription || starting) return;
      starting = true;
      try {
        const sub = await Location.watchHeadingAsync((reading) => {
          if (cancelled) return;
          const now = Date.now();
          // 0-3 on both platforms; low for a while: ask for a figure 8.
          if (compassNeedsCalibration(reading.accuracy)) {
            roughSince ??= now;
            if (now - roughSince >= COMPASS_CALIBRATION_HINT_MS) rescuerHeading.setNeedsCalibration(true);
          } else {
            roughSince = null;
            rescuerHeading.setNeedsCalibration(false);
          }
          // True north (corrected with the GPS position) when the phone knows it.
          const raw = reading.trueHeading >= 0 ? reading.trueHeading : reading.magHeading;
          if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return;
          smoothed = smoothHeading(smoothed, raw);
          compassRef.current = smoothed;
          const shown = headingRef.current;
          if (shown !== null && angleDiff(shown, smoothed) < COMPASS_MIN_CHANGE_DEG) return;
          if (now - compassAppliedAtRef.current < COMPASS_MIN_INTERVAL_MS) return;
          compassAppliedAtRef.current = now;
          headingRef.current = smoothed;
          // Only the cone hears this; the coords take it at the next fix.
          rescuerHeading.setHeading(smoothed);
        });
        if (cancelled || AppState.currentState !== 'active') sub.remove();
        else subscription = sub;
      } catch (error) {
        console.warn('Compass watch failed', error);
      } finally {
        starting = false;
      }
    };

    if (AppState.currentState === 'active') void start();
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void start();
      else stop();
    });

    return () => {
      cancelled = true;
      appStateSub.remove();
      stop();
    };
  }, [enabled, precise]);

  return coords;
}

// After a 404 (no rescuer profile), wait this long before trying again.
const LOCATION_NO_PROFILE_RETRY_MS = 30000;

/**
 * Uploads the rescuer's live GPS fix (with accuracy, heading, speed and its
 * age `ageMs` at send time) while a token exists. Checks every 3 s: a newer fix is sent at
 * once; with none, the last fix is sent again every 15 s so the rescuer stays
 * online. A fix over 9 min old, the phone's cached position, and a fix the
 * server refused (400) are never sent.
 * `targetSosId` (the server SOS the rescuer picked and has a route to, else
 * null) goes with every upload; a change is sent on the next 3 s check. It is
 * read through a ref, so a change never restarts the loop.
 * Never overlaps requests. A token that gets a 401 is not retried (logged once).
 */
export function useRescuerLocationSync(
  token: string | null | undefined,
  coords: RescuerCoords | null,
  onUnauthorized?: () => void,
  targetSosId: string | null = null,
) {
  const coordsRef = useRef(coords);
  coordsRef.current = coords;
  const targetSosIdRef = useRef(targetSosId);
  targetSosIdRef.current = targetSosId;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    // Offline sessions carry a locally generated token the backend can never accept.
    if (!token || token.startsWith('offline-')) return;

    let active = true;
    let inFlight = false;
    let tokenRejected = false;
    let noProfileLogged = false;
    let noProfileUntil = 0;
    let lastSent: { receivedAt: number; at: number; targetSosId: string | null } | null = null;
    // receivedAt of the newest fix the server refused (400).
    let rejectedAt: number | null = null;

    const tick = async () => {
      if (!active || inFlight || tokenRejected) return;
      const now = Date.now();
      if (now < noProfileUntil) return;
      const fix = uploadFixFrom(coordsRef.current);
      const target = normalizeTargetSosId(targetSosIdRef.current);
      if (!fix || locationUploadDecision(fix, lastSent, now, rejectedAt, target) !== 'send') return;

      inFlight = true;
      try {
        const result = await postRescuerLocation(token, fix, target);
        if (!active) return;
        if (result === 'ok') {
          lastSent = { receivedAt: fix.receivedAt, at: Date.now(), targetSosId: target };
        } else if (result === 'rejected') {
          rejectedAt = fix.receivedAt;
        } else if (result === 'unauthorized') {
          tokenRejected = true;
          console.warn('Rescuer location upload rejected (401); session token not accepted. Not retrying for this session.');
          onUnauthorizedRef.current?.();
        } else if (result === 'no_profile') {
          // Throttle retries instead of trying every tick.
          noProfileUntil = Date.now() + LOCATION_NO_PROFILE_RETRY_MS;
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
    }, LOCATION_CHECK_INTERVAL_MS);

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
const ASSIGNMENT_CHANGED_MSG = 'The assignment changed while you were offline, so your saved update was not sent.';

export type { AssignmentAction };

/**
 * Polls GET /api/rescuers/me/assignment every 10 s (and once on start) while a
 * real rescuer token exists. Calls `onNew` when the target changes (including
 * from none) and `onClosed` when an assignment disappears. A 401 stops polling
 * for this token (logged once) and calls `onUnauthorized`.
 * `runAction` performs Accept / Arrived; errors are passed to `onActionError`
 * with the server's message. When the server cannot be reached the action is
 * queued (`queuedAction`), shown on the card right away, and sent on the first
 * poll that reaches the server, if the assignment is still the same one.
 * With a `userId`, the last assignment and a queued action are kept on the
 * phone, so they survive the app being closed while offline.
 */
export function useRescuerAssignment(
  token: string | null | undefined,
  handlers: {
    onNew?: (assignment: Assignment) => void;
    onClosed?: () => void;
    onUnauthorized?: () => void;
    onActionError?: (message: string) => void;
    onActionQueued?: (action: AssignmentAction) => void;
    onActionSynced?: (action: AssignmentAction) => void;
  },
  userId?: string | null,
) {
  const [assignment, setAssignment] = useState<Assignment | null>(null);
  const [pendingAction, setPendingAction] = useState<AssignmentAction | null>(null);
  const [queuedAction, setQueuedAction] = useState<AssignmentAction | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  // undefined = nothing fetched yet for this token, so the first answer can still
  // announce an existing assignment without a spurious "closed".
  const lastKeyRef = useRef<string | null | undefined>(undefined);
  const assignmentRef = useRef<Assignment | null>(null);
  const queuedRef = useRef<QueuedAssignmentAction | null>(null);
  // Phone storage: written only after the saved state for this login was read.
  const storeKeyRef = useRef<string | null>(null);
  const storageReadyRef = useRef(false);

  const saveState = useCallback(() => {
    const key = storeKeyRef.current;
    if (!key || !storageReadyRef.current) return;
    const current = assignmentRef.current;
    if (!current) {
      void removeJson(key);
      return;
    }
    const state: SavedAssignmentState = { assignment: current, queued: queuedRef.current };
    void saveJson(key, state);
  }, []);

  const setQueue = useCallback((next: QueuedAssignmentAction | null) => {
    queuedRef.current = next;
    setQueuedAction(next ? next.action : null);
    saveState();
  }, [saveState]);

  /** Shows an assignment without announcing it (same target, local status only). */
  const showAssignment = useCallback((next: Assignment | null) => {
    assignmentRef.current = next;
    setAssignment(next);
    saveState();
  }, [saveState]);

  const applyAssignment = useCallback((next: Assignment | null) => {
    const prevKey = lastKeyRef.current;
    const nextKey = assignmentKey(next);
    lastKeyRef.current = nextKey;
    showAssignment(next);
    if (next && nextKey !== prevKey) {
      handlersRef.current.onNew?.(next);
    } else if (!next && prevKey) {
      handlersRef.current.onClosed?.();
    }
  }, [showAssignment]);

  useEffect(() => {
    storageReadyRef.current = false;
    storeKeyRef.current = userId ? storeKeyFor('zamboalert_rescuer_assignment', userId) : null;
    lastKeyRef.current = undefined;
    showAssignment(null);
    setQueue(null);
    // Offline sessions carry a locally generated token the backend can never accept.
    if (!token || token.startsWith('offline-')) return;

    let active = true;
    let inFlight = false;
    let tokenRejected = false;

    /** Shows the assignment (and queued tap) saved before the app was closed. */
    const restoreSaved = async () => {
      const key = storeKeyRef.current;
      if (key) {
        const saved = parseSavedAssignmentState(await loadJson<unknown>(key));
        if (!active) return;
        if (saved && !assignmentRef.current) {
          lastKeyRef.current = assignmentKey(saved.assignment);
          queuedRef.current = saved.queued;
          setQueuedAction(saved.queued ? saved.queued.action : null);
          const shown = saved.queued
            ? withLocalStatus(saved.assignment, saved.queued.action, new Date().toISOString())
            : saved.assignment;
          assignmentRef.current = shown;
          setAssignment(shown);
        }
      }
      if (!active) return;
      storageReadyRef.current = true;
      saveState();
    };

    const rejectToken = () => {
      tokenRejected = true;
      console.warn('Assignment check rejected (401); session token not accepted. Not retrying for this session.');
      handlersRef.current.onUnauthorized?.();
    };

    /** Sends a queued Accept/Arrived if it still applies; on a network error it waits for the next tick. */
    const replayQueued = async (queued: QueuedAssignmentAction, server: Assignment | null) => {
      const decision = replayDecision(queued, server);
      if (decision !== 'send') {
        if (queuedRef.current === queued) setQueue(null);
        if (decision === 'drop') handlersRef.current.onActionError?.(ASSIGNMENT_CHANGED_MSG);
        applyAssignment(server);
        return;
      }
      try {
        const sent = queued.action === 'accept' ? await acceptAssignment(token) : await markArrived(token);
        if (!active) return;
        // A newer tap (e.g. Arrived after Accept) waits for the next tick; keep showing it.
        if (queuedRef.current !== queued) return;
        setQueue(null);
        applyAssignment(sent);
        handlersRef.current.onActionSynced?.(queued.action);
      } catch (error) {
        if (!active) return;
        if (isNetworkError(error)) return; // still offline: keep the queue and the local status
        if (error instanceof AssignmentRequestError && error.status === 401) {
          rejectToken();
          return;
        }
        if (queuedRef.current === queued) setQueue(null);
        handlersRef.current.onActionError?.(error instanceof Error ? error.message : 'Request failed.');
        applyAssignment(server);
      }
    };

    const tick = async () => {
      if (!active || inFlight || tokenRejected || !storageReadyRef.current) return;
      inFlight = true;
      try {
        const next = await fetchAssignment(token);
        if (!active) return;
        const queued = queuedRef.current;
        if (queued) await replayQueued(queued, next);
        else applyAssignment(next);
      } catch (error) {
        if (!active) return;
        if (error instanceof AssignmentRequestError && error.status === 401) rejectToken();
        // Offline or server errors: keep the last known assignment; next tick retries.
      } finally {
        inFlight = false;
      }
    };

    void restoreSaved().then(() => tick());
    const timer = setInterval(() => {
      void tick();
    }, ASSIGNMENT_POLL_INTERVAL_MS);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token, userId, applyAssignment, showAssignment, setQueue, saveState]);

  const runAction = useCallback(
    async (action: AssignmentAction) => {
      if (!token || token.startsWith('offline-') || pendingAction) return;
      const current = assignmentRef.current;
      setPendingAction(action);
      try {
        const next = action === 'accept' ? await acceptAssignment(token) : await markArrived(token);
        setQueue(null);
        applyAssignment(next);
      } catch (error) {
        if (isNetworkError(error) && current && assignmentKey(assignmentRef.current) === assignmentKey(current)) {
          const queued = queueAction(queuedRef.current, current, action);
          setQueue(queued);
          showAssignment(withLocalStatus(assignmentRef.current ?? current, queued.action, new Date().toISOString()));
          handlersRef.current.onActionQueued?.(queued.action);
          return;
        }
        const message = error instanceof Error ? error.message : 'Request failed.';
        handlersRef.current.onActionError?.(message);
      } finally {
        setPendingAction(null);
      }
    },
    [token, pendingAction, applyAssignment, showAssignment, setQueue],
  );

  return { assignment, pendingAction, queuedAction, runAction };
}
