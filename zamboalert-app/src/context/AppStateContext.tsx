// src/context/AppStateContext.tsx
import React, { createContext, useContext, useEffect, useRef, useState, ReactNode } from 'react';
import { Alert, AppState, PermissionsAndroid, Platform } from 'react-native';
import * as Location from 'expo-location';
import { onPermissionsChanged } from '../services/devicePermissions';
const BLEAdvertiser = require('react-native-ble-advertiser') as typeof import('react-native-ble-advertiser');

import { API_BASE_URL } from '../config';
import { useAuth } from './AuthContext';
import { isCitizenSessionRejected } from '../services/citizenSession';
import { putSosPhoto, PhotoUploadOutcome, SosPhoto } from '../services/sosPhotoUpload';
import { fetchWithTimeout } from '../services/fetchWithTimeout';
import { createSosCancelQueue, PENDING_CANCELS_KEY } from '../services/sosCancelQueue';
import { loadJson, removeJson, saveJson } from '../services/localStore';
import { parseSavedSos, SAVED_SOS_KEY, SavedSos } from '../services/savedSos';
import { GpsStatus, LAST_KNOWN_MAX_AGE_MS, quickFix } from '../services/phoneLocation';
import { parseRescuerPosition, RescuerPosition } from '../services/helpProgress';
import { createRescueAlerts, RESCUE_TOLD_KEY } from '../services/rescueAlerts';
import {
  dismissNotification,
  isInFront,
  onPush,
  postNotification,
  pushAcceptedFor,
  shownByPush,
  wasPushHeldBack,
} from '../services/notifications';
import {
  BEACON_REFRESH_MIN_MS,
  BeaconFix,
  SOS_COMPANY_ID,
  beaconNameForUser,
  beaconNeedsScanResponse,
  describeSosBeacon,
  isBeaconSession,
  newBeaconSession,
  parseSosBeaconPayload,
  shouldRefreshBeaconFix,
  sosBeaconPayloads,
} from '../services/sosBeacon';
import { shouldSendMovedSos } from '../services/sosMoveUpdate';
import { chipsToNeeds, sanitizeDescription } from '../services/sosNeeds';
import { keepChipsFor } from '../services/sosDetails';
import {
  createSosDetailsQueue,
  EMPTY_DETAILS_STATE,
  SOS_DETAILS_KEY,
  SosDetailsPayload,
  SosDetailsState,
  sosDetailsKey,
} from '../services/sosDetailsQueue';

const SOS_SERVICE_UUID = 'fef10001-7b82-4b93-b2c2-0f81ea3300a1';
// The beacon session byte of the last SOS this phone sent, so the next differs.
const LAST_BEACON_SESSION_KEY = 'zamboalert_last_beacon_session';
// The server hides an SOS from the live map 10 min after its last heartbeat;
// re-send well inside that.
const SOS_HEARTBEAT_MS = 60_000;
// While the SOS has not reached the server (offline, weak signal), retry this often
// so it lands on the map soon after the phone reconnects.
const SOS_RETRY_MS = 15_000;
// The heartbeat timer ticks this often; each tick decides whether a send is due
// (heartbeat, retry, or the citizen moved, see sosMoveUpdate).
const SOS_TICK_MS = 5_000;
// A cancel that could not reach the server is retried this often, for this long
// (after 10 min the server hides an SOS with no heartbeat anyway).
const SOS_CANCEL_RETRY_MS = 30_000;
// How often to ask the server whether a rescuer was assigned / the SOS resolved.
const SOS_STATUS_POLL_MS = 15_000;
// While a rescuer is assigned/on the way, poll faster so their map position stays live.
const SOS_STATUS_POLL_FAST_MS = 5_000;

// A beacon start that neither succeeds nor fails within this time counts as failed.
const BLE_START_TIMEOUT_MS = 5_000;
// While the SOS beacon is on, check this often whether it should be restarted
// with a newer position (shouldRefreshBeaconFix limits restarts to one per 15 s).
const BEACON_CHECK_MS = 5_000;

// The SOS waits at most this long for a fresh GPS fix before it is sent with the
// last known position (or none); a later heartbeat adds the location.
const SOS_FIX_TIMEOUT_MS = 8_000;
// With no fix after this long, the GPS row says "No fix" instead of "Searching…".
const GPS_SEARCH_GIVE_UP_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const SIGN_IN_AGAIN_MSG = 'Sign in again to send your SOS to the barangay (Bluetooth still active)';

type LogEntry = {
  id: string;
  type: 'info' | 'sos' | 'detected';
  message: string;
  time: string;
};

type Coords = {
  lat: number;
  lng: number;
  /** Horizontal accuracy radius in metres, when the OS reports one. */
  accuracy?: number | null;
  /** When the fix was taken (ms since epoch). */
  fixedAt?: number;
};

function toCoords(pos: Location.LocationObject): Coords {
  const acc = pos.coords.accuracy;
  return {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracy: typeof acc === 'number' && Number.isFinite(acc) ? acc : null,
    fixedAt: pos.timestamp || Date.now(),
  };
}

/** The position to put in the beacon: none when the fix is older than 30 min. */
function beaconFixFrom(c: Coords | null, now: number): BeaconFix | null {
  if (!c) return null;
  if (typeof c.fixedAt === 'number' && now - c.fixedAt > LAST_KNOWN_MAX_AGE_MS) return null;
  return { lat: c.lat, lng: c.lng, accuracy: c.accuracy ?? null };
}

/** "Jp · FLOOD, GPS ±8 m" — what a beacon payload says, for the log. */
function beaconLabel(payload: number[], type: string): string {
  const info = parseSosBeaconPayload([0xff, 0xff, ...payload]);
  const base = describeSosBeacon(info?.name ?? '', payload.length > 0 ? type : null);
  if (!info || info.lat === null) return base;
  const accuracy = info.accuracy === null
    ? ''
    : info.accuracy >= 255 ? ' ±255+ m' : ` ±${info.accuracy} m`;
  const gps = `GPS${accuracy}`;
  return base ? `${base}, ${gps}` : gps;
}

/** Result of trying the beacon payload variants once. */
type BeaconAttempt =
  /** `gps`: the payload carries the position; `gpsRefused`: GPS payloads failed, a plain one worked. */
  | { outcome: 'sent'; payload: number[]; gps: boolean; gpsRefused: boolean }
  | { outcome: 'failed' }
  /** The SOS was stopped or restarted meanwhile; nothing is broadcasting for it. */
  | { outcome: 'stale' };

type DisasterType = 'earthquake' | 'flood' | 'landslide' | null;

export type SosServerStatus =
  | 'active'
  | 'assigned'
  | 'accepted'
  | 'arrived'
  | 'resolved'
  | 'cancelled';

const SOS_STATUSES: SosServerStatus[] = [
  'active', 'assigned', 'accepted', 'arrived', 'resolved', 'cancelled',
];

/** Delivery state of the photo attached to the current SOS. */
export type SosPhotoStatus = 'none' | 'sending' | 'sent' | 'retrying' | 'failed';

/** Subset of the server's SOS status object that the app uses. */
type SosStatusPayload = {
  status: SosServerStatus;
  rescuerName: string | null;
  /** When that rescuer was assigned (ISO), when the server reports it. */
  assignedAt: string | null;
  /** The assigned rescuer's live position, when the server has a recent one. */
  rescuer: RescuerPosition | null;
};

/** Statuses during which the server may send the rescuer's position. */
function hasRescuerOnTheWay(status: SosServerStatus | null): boolean {
  return status === 'assigned' || status === 'accepted' || status === 'arrived';
}

type AppStateContextType = {
  sosActive: boolean;
  disasterType: DisasterType;
  bluetoothOn: boolean;
  gpsLocked: boolean;
  /** Why the phone has or has no GPS position (for the status rows). */
  gpsStatus: GpsStatus;
  coords: Coords | null;
  log: LogEntry[];
  /** Server-side state of the current/last SOS; null when none is known. */
  sosServerStatus: SosServerStatus | null;
  /** Name of the rescuer assigned to the SOS, when the server reports one. */
  sosRescuerName: string | null;
  /** Live position of the assigned rescuer (assigned/accepted/arrived only). */
  sosRescuerPosition: RescuerPosition | null;
  /** Whether the SOS photo has reached the server. */
  sosPhotoStatus: SosPhotoStatus;
  /** Local URI of the photo attached to the active SOS, for preview. */
  sosPhotoUri: string | null;
  /** What the citizen said they need for the active SOS, and whether it reached the server. */
  sosDetails: SosDetailsState;
  startBeacon: (type: string) => Promise<void>;
  stopBeacon: () => Promise<void>;
  /** Attaches a photo to the active SOS and sends it to the server. */
  attachSosPhoto: (photo: SosPhoto) => void;
  /**
   * Saves the need chips + description for the active SOS on the phone and
   * sends them now, or with the next request that reaches the server.
   */
  sendSosDetails: (chipIds: string[], description: string) => void;
  /** Clears a resolved/cancelled status so its banner goes away. */
  dismissSosStatus: () => void;
};

const AppStateContext = createContext<AppStateContextType | null>(null);

function createClientId() {
  return `phone-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseStatusPayload(data: unknown): SosStatusPayload | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as { status?: unknown; rescuerName?: unknown; assignedAt?: unknown; rescuer?: unknown };
  if (typeof raw.status !== 'string' || !SOS_STATUSES.includes(raw.status as SosServerStatus)) {
    return null;
  }
  const name = typeof raw.rescuerName === 'string' && raw.rescuerName.trim()
    ? raw.rescuerName.trim()
    : null;
  return {
    status: raw.status as SosServerStatus,
    rescuerName: name,
    assignedAt: typeof raw.assignedAt === 'string' && raw.assignedAt ? raw.assignedAt : null,
    rescuer: parseRescuerPosition(raw.rescuer),
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { user, session, logout } = useAuth();
  const clientIdRef = useRef(createClientId());

  const [sosActive, setSosActive]       = useState(false);
  const [disasterType, setDisasterType] = useState<DisasterType>(null);
  const [bluetoothOn, setBluetoothOn]   = useState(false);
  const [gpsStatus, setGpsStatus]       = useState<GpsStatus>('searching');
  const gpsLocked = gpsStatus === 'locked';
  const [coords, setCoords]             = useState<Coords | null>(null);
  const [sosServerStatus, setSosServerStatus] = useState<SosServerStatus | null>(null);
  const [sosRescuerName, setSosRescuerName]   = useState<string | null>(null);
  const [sosRescuerPosition, setSosRescuerPosition] = useState<RescuerPosition | null>(null);
  const [sosPhotoStatus, setSosPhotoStatus]   = useState<SosPhotoStatus>('none');
  const [sosPhotoUri, setSosPhotoUri]         = useState<string | null>(null);
  const [sosDetails, setSosDetails]           = useState<SosDetailsState>(EMPTY_DETAILS_STATE);
  const [log, setLog]                  = useState<LogEntry[]>([
    { id: '1', type: 'info', message: 'App initialized', time: nowLabel() },
  ]);

  // Refs read by the SOS heartbeat / poll timers (avoids stale closures).
  const coordsRef            = useRef<Coords | null>(null);
  const sosActiveRef         = useRef(false);
  const sosGenerationRef     = useRef(0);
  const heartbeatTimerRef    = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatInFlightRef = useRef(false);
  const heartbeatFailedRef   = useRef(false);
  const lastSendOkAtRef      = useRef(0);
  // Whether the last SOS send that reached the server carried a location.
  const lastSentHadLocationRef = useRef(false);
  // Kept on the phone while the SOS is on, so an app restart resumes it.
  const sosTypeRef           = useRef<string | null>(null);
  const sosStartedAtRef      = useRef(0);
  // Who pressed this SOS: its rescue updates are never shown to anyone who
  // signs in on this phone after them.
  const sosOwnerIdRef        = useRef<string | null>(null);
  // Beacon session byte of this SOS: rescuers tell a new SOS from this one by it.
  const beaconSessionRef     = useRef<number | null>(null);
  // BLE beacon operations (start, restart with a new position) run one at a
  // time through this queue; `pending` counts the queued and running ones.
  const bleQueueRef          = useRef<Promise<void>>(Promise.resolve());
  const bleOpsPendingRef     = useRef(0);
  // The SOS generation whose beacon started, so it may be restarted with a newer
  // position; the position it carries (null: none); when it last (re)started.
  const beaconGenerationRef  = useRef(0);
  const beaconFixRef         = useRef<BeaconFix | null>(null);
  const beaconStartedAtRef   = useRef(0);
  // This phone refused the GPS payloads: keep the plain beacon for this SOS.
  const beaconGpsRefusedRef  = useRef(false);
  // The last restart failed and nothing is broadcasting; retried every 15 s.
  const beaconFailedRef      = useRef(false);
  // The heartbeat sends a moved citizen's new position (see sosMoveUpdate).
  const lastSentPositionRef  = useRef<Coords | null>(null);
  const lastSendAttemptAtRef = useRef(0);
  const userRef              = useRef(user);
  userRef.current = user;
  const userIdRef            = useRef<string | null>(user?.id ?? null);
  userIdRef.current = user?.id ?? null;
  const sessionTokenRef     = useRef<string | null>(session?.token ?? null);
  // Server SOS credentials (memory only; the ownerKey is returned once).
  const sosIdRef             = useRef<string | null>(null);
  const sosOwnerKeyRef       = useRef<string | null>(null);
  const postInFlightRef      = useRef(false);
  const cancelQueueRef       = useRef(createSosCancelQueue({
    load: () => loadJson<unknown>(PENDING_CANCELS_KEY),
    save: (list) => saveJson(PENDING_CANCELS_KEY, list),
    baseUrl: API_BASE_URL,
    fetchFn: (url, init) => fetch(url, init),
  }));
  // Need chips + description of the active SOS (see sosDetailsQueue): kept on
  // the phone, carried by every POST / heartbeat, retried until accepted.
  const detailsQueueRef      = useRef(createSosDetailsQueue({
    load: () => loadJson<unknown>(SOS_DETAILS_KEY),
    save: (value) => saveJson(SOS_DETAILS_KEY, value),
    clear: () => removeJson(SOS_DETAILS_KEY),
  }));
  // Notifications about the rescuer (see rescueAlerts).
  const rescueAlertsRef      = useRef(createRescueAlerts({
    load: () => loadJson<unknown>(RESCUE_TOLD_KEY),
    save: (told) => saveJson(RESCUE_TOLD_KEY, told),
    clear: () => removeJson(RESCUE_TOLD_KEY),
    post: postNotification,
    dismiss: dismissNotification,
    inFront: isInFront,
    pushAccepted: async () => {
      const ownerId = sosOwnerIdRef.current;
      return ownerId !== null && pushAcceptedFor(ownerId);
    },
    pushHeldBack: wasPushHeldBack,
    shownByPush,
  }));
  const pollTimerRef         = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollInFlightRef      = useRef(false);
  // A push said the SOS changed: the next poll runs whatever the interval.
  const pollWantedRef        = useRef(false);
  const lastStatusAtRef      = useRef(0);
  const lastPollAtRef        = useRef(0);
  const sosServerStatusRef   = useRef<SosServerStatus | null>(null);
  // SOS photo: the image, the SOS id it reached, the upload in flight (one at a
  // time) and whether the server refused it for good.
  const sosPhotoRef          = useRef<SosPhoto | null>(null);
  const sosPhotoSentToRef    = useRef<string | null>(null);
  const photoInFlightRef     = useRef<SosPhoto | null>(null);
  const photoFailedRef       = useRef(false);

  useEffect(() => {
    coordsRef.current = coords;
  }, [coords]);

  useEffect(() => {
    sosServerStatusRef.current = sosServerStatus;
  }, [sosServerStatus]);

  useEffect(() => {
    sessionTokenRef.current = session?.token ?? null;
  }, [session]);

  // The details card follows the details queue.
  useEffect(() => {
    setSosDetails(detailsQueueRef.current.state());
    return detailsQueueRef.current.subscribe(setSosDetails);
  }, []);

  // A saved login can outlive its account or the server's signing key. Rescuers
  // are checked by their own session guard.
  useEffect(() => {
    const token = session?.token;
    if (user?.role !== 'citizen' || !token || token.startsWith('offline-')) return;
    let active = true;
    void isCitizenSessionRejected(token).then((rejected) => {
      // Never sign out during an SOS: the controls to stop the beacon would disappear.
      if (!active || !rejected || sosActiveRef.current) return;
      logout({ forgetOffline: true });
      Alert.alert('Signed out', 'Your session has ended. Please sign in again.');
    });
    return () => {
      active = false;
    };
  }, [session?.token]);

  /** Store a position; only a fresh fix (not the OS cache) counts as a GPS lock. */
  function applyFix(next: Coords, fresh: boolean) {
    coordsRef.current = next;
    setCoords(next);
    if (fresh) setGpsStatus('locked');
  }

  // Keep the position fresh while the app is open (a GPS fix every ~2 s),
  // so the Status screen never shows a position from app start. Starts again
  // when the app returns to the foreground, so turning Location on or granting
  // the permission in Settings takes effect without a restart.
  // Only checks the permission, never asks: the first-run setup screen
  // (after login) asks, and a grant there starts the watch at once.
  useEffect(() => {
    let watcher: Location.LocationSubscription | null = null;
    let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
    let starting = false;
    let cancelled = false;

    const start = async () => {
      if (watcher || starting || cancelled) return;
      starting = true;
      try {
        const { status } = await Location.getForegroundPermissionsAsync();
        if (cancelled) return;
        if (status !== 'granted') {
          setGpsStatus('denied');
          return;
        }
        if (!(await Location.hasServicesEnabledAsync())) {
          if (!cancelled) setGpsStatus('off');
          return;
        }
        if (cancelled) return;
        setGpsStatus((s) => (s === 'locked' ? s : 'searching'));
        // The OS cache gives a position at once while the first fix comes in.
        const cached = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_MAX_AGE_MS })
          .catch(() => null);
        if (!cancelled && cached && !coordsRef.current) applyFix(toCoords(cached), false);
        let gotFix = false;
        if (giveUpTimer) clearTimeout(giveUpTimer);
        giveUpTimer = setTimeout(() => {
          if (!gotFix && !cancelled) setGpsStatus('unavailable');
        }, GPS_SEARCH_GIVE_UP_MS);
        // High = GPS. Balanced falls back to coarse network location, which
        // offline is hundreds of metres off. (On Android, BestForNavigation
        // asks for the same GPS priority, so there is nothing to switch to
        // during an SOS.)
        const sub = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.High,
            timeInterval: 2000,
            distanceInterval: 0,
          },
          (pos) => {
            gotFix = true;
            applyFix(toCoords(pos), true);
          },
        );
        if (cancelled) sub.remove();
        else watcher = sub;
      } catch (e) {
        if (!cancelled) setGpsStatus((s) => (s === 'locked' ? s : 'unavailable'));
      } finally {
        starting = false;
      }
    };

    void start();
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void start();
    });
    const stopPermissionSub = onPermissionsChanged(() => void start());
    return () => {
      cancelled = true;
      appStateSub.remove();
      stopPermissionSub();
      if (giveUpTimer) clearTimeout(giveUpTimer);
      watcher?.remove();
    };
  }, []);

  function addLog(type: LogEntry['type'], message: string) {
    setLog((prev) => [{ id: String(Date.now()), type, message, time: nowLabel() }, ...prev]);
  }

  /**
   * Position for an SOS send. Never waits more than SOS_FIX_TIMEOUT_MS for a
   * fresh fix: then it uses the OS's last known position or the app's previous
   * fix, so a phone indoors still sends its SOS right away.
   */
  async function refreshCoords(): Promise<Coords | null> {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setGpsStatus('denied');
        return coordsRef.current;
      }
    } catch {
      return coordsRef.current;
    }
    const { fix, source } = await quickFix<Coords>({
      current: async () => toCoords(await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      })),
      lastKnown: async () => {
        const pos = await Location.getLastKnownPositionAsync();
        return pos ? toCoords(pos) : null;
      },
      previous: coordsRef.current,
    }, SOS_FIX_TIMEOUT_MS);
    if (fix && fix !== coordsRef.current) applyFix(fix, source === 'current');
    return fix;
  }

  // ─── Server credentials + status polling ──────────────────────────────────

  function stopStatusPolling() {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  function clearSosCredentials() {
    stopStatusPolling();
    sosIdRef.current = null;
    sosOwnerKeyRef.current = null;
    persistSos();
  }

  /** Saves the active SOS on the phone (or nothing, when no SOS is on). */
  function persistSos() {
    const userId = userIdRef.current;
    const type = sosTypeRef.current;
    if (!sosActiveRef.current || !userId || !type) return;
    const saved: SavedSos = {
      v: 1,
      userId,
      type,
      clientId: clientIdRef.current,
      startedAt: sosStartedAtRef.current,
      sosId: sosIdRef.current,
      ownerKey: sosOwnerKeyRef.current,
      beaconSession: beaconSessionRef.current,
    };
    void saveJson(SAVED_SOS_KEY, saved);
  }

  // Resume an SOS that was still on when the app was closed or killed.
  useEffect(() => {
    if (user?.role !== 'citizen' || !user.id) return;
    let active = true;
    void loadJson<unknown>(SAVED_SOS_KEY).then((raw) => {
      if (!active || raw === null || sosActiveRef.current) return;
      const saved = parseSavedSos(raw, user.id, Date.now());
      if (!saved) {
        void removeJson(SAVED_SOS_KEY);
        return;
      }
      void startBeacon(saved.type, saved);
    });
    return () => {
      active = false;
    };
  }, [user?.id, user?.role]);

  /**
   * Poll GET /api/sos/:id/status while this SOS is open: every 15 s, or every
   * 5 s while a rescuer is assigned/coming (the timer ticks every 5 s and skips
   * until the interval for the current status has passed).
   */
  function startStatusPolling(generation: number) {
    stopStatusPolling();
    lastPollAtRef.current = Date.now();
    const timer = setInterval(() => {
      if (sosGenerationRef.current !== generation) {
        // Only ever clear this timer, never a newer SOS's one.
        clearInterval(timer);
        if (pollTimerRef.current === timer) pollTimerRef.current = null;
        return;
      }
      void pollServerStatus(generation);
    }, SOS_STATUS_POLL_FAST_MS);
    pollTimerRef.current = timer;
  }

  /** One status request, when one is due (or a push asked for it). */
  async function pollServerStatus(generation: number) {
    const id = sosIdRef.current;
    const key = sosOwnerKeyRef.current;
    if (!id || !key) return;
    // Never overlap with another status request or a heartbeat.
    if (pollInFlightRef.current || heartbeatInFlightRef.current) return;
    if (!pollWantedRef.current) {
      const fast = sosServerStatusRef.current === 'assigned' || sosServerStatusRef.current === 'accepted';
      const interval = fast ? SOS_STATUS_POLL_FAST_MS : SOS_STATUS_POLL_MS;
      // Polled, or a heartbeat already brought a fresh status, within this interval
      // (1 s slack so timer jitter doesn't skip every other poll).
      if (Date.now() - lastPollAtRef.current < interval - 1000) return;
      if (Date.now() - lastStatusAtRef.current < interval - 1000) return;
    }

    pollWantedRef.current = false;
    pollInFlightRef.current = true;
    lastPollAtRef.current = Date.now();
    try {
      const response = await fetchWithTimeout(
        `${API_BASE_URL}/api/sos/${encodeURIComponent(id)}/status`,
        { headers: { 'X-SOS-Key': key } },
      );
      if (sosGenerationRef.current !== generation || sosIdRef.current !== id) return;
      if (response.status === 403 || response.status === 404) {
        // Server no longer knows this SOS; the next heartbeat re-creates it.
        clearSosCredentials();
        return;
      }
      if (!response.ok) return;
      const payload = parseStatusPayload(await readJson(response));
      if (payload) applyServerStatus(payload, generation);
    } catch (error) {
      // Network hiccup; the heartbeat path reports connectivity problems.
      console.warn('SOS status poll failed', error);
    } finally {
      pollInFlightRef.current = false;
    }
  }

  // A push about the SOS (arrived while the app is open, or tapped): ask the
  // server now. With a request already running, the next timer tick asks again.
  useEffect(() => onPush('sos', () => {
    pollWantedRef.current = true;
    void pollServerStatus(sosGenerationRef.current);
  }), []);

  /** Apply a status object from the server (heartbeat, poll or 409). */
  function applyServerStatus(payload: SosStatusPayload, generation: number) {
    if (sosGenerationRef.current !== generation) return;
    lastStatusAtRef.current = Date.now();

    if (payload.status === 'resolved') {
      clearSosCredentials();
      setSosServerStatus('resolved');
      setSosRescuerName(payload.rescuerName);
      setSosRescuerPosition(null);
      void stopLocalBeacon();
      addLog('info', 'Your SOS was marked resolved: a rescuer or the barangay closed it');
      return;
    }

    if (payload.status === 'cancelled') {
      // Closed on the server (e.g. replaced by a newer SOS from this account).
      // Stop syncing; the local Bluetooth beacon keeps running.
      clearSosCredentials();
      stopHeartbeat();
      void rescueAlertsRef.current.end();
      // The details can no longer reach this SOS.
      detailsQueueRef.current.drop();
      // With no server SOS left, a photo that never arrived can't be delivered.
      if (sosPhotoSentToRef.current === null) failSosPhoto(generation, 'SOS closed on the server');
      setSosServerStatus(null);
      setSosRescuerName(null);
      setSosRescuerPosition(null);
      addLog('info', 'SOS was closed on the server (Bluetooth still active)');
      return;
    }

    setSosServerStatus(payload.status);
    setSosRescuerName(payload.rescuerName);
    setSosRescuerPosition(hasRescuerOnTheWay(payload.status) ? payload.rescuer : null);

    const sosId = sosIdRef.current;
    const ownerId = sosOwnerIdRef.current;
    if (!sosId || !ownerId) return;
    void rescueAlertsRef.current.update({
      sosId,
      status: payload.status,
      rescuer: payload.rescuerName,
      assignedAt: payload.assignedAt,
      startedAt: sosStartedAtRef.current,
      isCurrent: () => sosGenerationRef.current === generation
        && sosIdRef.current === sosId
        && userIdRef.current === ownerId,
    });
  }

  // ─── SOS photo ────────────────────────────────────────────────────────────

  function clearSosPhoto() {
    sosPhotoRef.current = null;
    sosPhotoSentToRef.current = null;
    photoInFlightRef.current = null;
    photoFailedRef.current = false;
    setSosPhotoUri(null);
    setSosPhotoStatus('none');
  }

  /** The photo can never reach the server for this SOS; stop retrying. */
  function failSosPhoto(generation: number, reason: string) {
    if (sosGenerationRef.current !== generation) return;
    if (!sosPhotoRef.current || photoFailedRef.current) return;
    photoFailedRef.current = true;
    setSosPhotoStatus('failed');
    addLog('info', `Photo could not be sent to responders (${reason})`);
  }

  /**
   * Sends the stored photo to the current server SOS unless it already reached
   * that id. Safe to call any time: it does nothing without a photo, after a
   * permanent failure, or while another upload is running.
   */
  async function uploadSosPhoto(generation: number) {
    const photo = sosPhotoRef.current;
    if (!photo || photoFailedRef.current) return;
    if (sosGenerationRef.current !== generation || !sosActiveRef.current) return;
    if (photoInFlightRef.current) return;

    const id = sosIdRef.current;
    const key = sosOwnerKeyRef.current;
    if (!id || !key) {
      // No server SOS yet; the photo goes up right after the POST succeeds.
      if (sessionTokenRef.current?.startsWith('offline-')) {
        failSosPhoto(generation, 'offline session');
        return;
      }
      // Until a send has failed, the first POST is still being attempted.
      setSosPhotoStatus(heartbeatFailedRef.current ? 'retrying' : 'sending');
      return;
    }
    if (sosPhotoSentToRef.current === id) return;

    photoInFlightRef.current = photo;
    setSosPhotoStatus('sending');
    let outcome: PhotoUploadOutcome;
    try {
      outcome = await putSosPhoto(fetch, API_BASE_URL, id, key, photo);
    } finally {
      if (photoInFlightRef.current === photo) photoInFlightRef.current = null;
    }
    // Stopped, restarted or replaced while uploading: leave the new state alone.
    if (sosGenerationRef.current !== generation || sosPhotoRef.current !== photo) return;

    if (outcome === 'rejected') {
      failSosPhoto(generation, 'refused by the server');
      return;
    }
    if (outcome === 'sent') {
      sosPhotoSentToRef.current = id;
      addLog('info', 'Photo sent to responders');
    }
    // 'gone' / 'retry': the heartbeat re-creates a lost SOS and retries the photo.
    setSosPhotoStatus(outcome === 'sent' ? 'sent' : 'retrying');
    // The SOS was re-created under a new id while this upload ran.
    if (sosIdRef.current && sosIdRef.current !== id) void uploadSosPhoto(generation);
  }

  /** Attach a photo to the active SOS; it is sent now or as soon as the SOS reaches the server. */
  function attachSosPhoto(photo: SosPhoto) {
    if (!sosActiveRef.current) return;
    const generation = sosGenerationRef.current;
    sosPhotoRef.current = photo;
    sosPhotoSentToRef.current = null;
    photoInFlightRef.current = null;
    photoFailedRef.current = false;
    // An empty uri means the camera failed before a photo was taken.
    setSosPhotoUri(photo.uri || null);
    if (!photo.base64) {
      failSosPhoto(generation, 'the camera or photo resize failed');
      return;
    }
    void uploadSosPhoto(generation);
  }

  // ─── SOS details (what the citizen needs) ──────────────────────────────────

  /** The fields the details add to a POST / heartbeat body (none when there are no details). */
  function detailsBody(details: SosDetailsPayload | null): { needs?: number; description?: string } {
    return details ? { needs: details.needs, description: details.description } : {};
  }

  /** Reports a POST / heartbeat to the details queue; sends again if it missed a newer edit. */
  function noteDetailsSend(details: SosDetailsPayload | null, ok: boolean) {
    const queue = detailsQueueRef.current;
    queue.noteSend(details ? details.version : null, ok);
    if (queue.flushDue()) setTimeout(() => void flushSosDetails(), 0);
  }

  /**
   * Sends waiting details now with a heartbeat PUT (same body as the heartbeat,
   * plus the details). Without a server SOS yet, the POST retry carries them.
   */
  async function flushSosDetails() {
    const queue = detailsQueueRef.current;
    if (!queue.pending() || !sosActiveRef.current) return;
    const type = sosTypeRef.current;
    const id = sosIdRef.current;
    const key = sosOwnerKeyRef.current;
    if (!type || !id || !key) return;
    // A heartbeat on its way carries the newest details, or reports back to
    // noteDetailsSend, which sends again.
    if (heartbeatInFlightRef.current) return;
    const generation = sosGenerationRef.current;
    heartbeatInFlightRef.current = true;
    lastSendAttemptAtRef.current = Date.now();
    try {
      // The position the phone has now, else the one the server has: a null
      // position would clear the map pin.
      await putSosHeartbeat(type, coordsRef.current ?? lastSentPositionRef.current, generation, id, key);
    } finally {
      heartbeatInFlightRef.current = false;
    }
  }

  /** The citizen pressed Send details on the active SOS. */
  function sendSosDetails(chipIds: string[], description: string) {
    if (!sosActiveRef.current) return;
    const type = sosTypeRef.current;
    const kept = keepChipsFor(chipIds, type);
    detailsQueueRef.current.edit({
      chipIds: kept,
      description: sanitizeDescription(description),
      needs: chipsToNeeds(kept, type),
    });
    void flushSosDetails();
  }

  // While the SOS is on, waiting details are re-sent when no request carried
  // them for 30 s (checked every 5 s), and at once when the app comes back.
  useEffect(() => {
    if (!sosActive) return;
    const timer = setInterval(() => {
      if (detailsQueueRef.current.flushDue()) void flushSosDetails();
    }, SOS_TICK_MS);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && detailsQueueRef.current.pending()) void flushSosDetails();
    });
    return () => {
      clearInterval(timer);
      appStateSub.remove();
    };
  }, [sosActive]);

  // ─── Server calls ─────────────────────────────────────────────────────────

  /** Sends the saved cancels (DELETE /api/sos/:id); what fails stays for later. */
  async function flushSosCancels(announce: boolean) {
    const sent = await cancelQueueRef.current.flush();
    if (sent.length && announce) addLog('info', 'Server told that your SOS is off — cleared from the map');
  }

  /**
   * Saves the cancel on the phone, then sends it. Offline, it is retried every
   * 30 s, when the app comes back to the foreground, and after a restart.
   */
  async function cancelServerSos(id: string, key: string, quiet = false) {
    try {
      await cancelQueueRef.current.add(id, key);
      const sent = await cancelQueueRef.current.flush();
      if (quiet) return;
      addLog(
        'info',
        sent.includes(id)
          ? 'Phone GPS SOS cleared from map'
          : 'No connection: rescuers may still see your SOS. The server will be told when this phone reconnects',
      );
    } catch (error) {
      console.error('Failed to clear citizen SOS', error);
    }
  }

  // Cancels still waiting from before, including from an earlier run of the app.
  useEffect(() => {
    const retry = () => void flushSosCancels(true).catch(() => {});
    retry();
    const timer = setInterval(retry, SOS_CANCEL_RETRY_MS);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') retry();
    });
    return () => {
      clearInterval(timer);
      appStateSub.remove();
    };
  }, []);

  /** Report a failed server send; only the first failure of a streak is logged. */
  function reportSendFailure(mode: 'initial' | 'heartbeat', message: string) {
    if (mode === 'initial' || !heartbeatFailedRef.current) {
      addLog('info', message);
    }
    heartbeatFailedRef.current = true;
  }

  /** Log the first send and recovery after a failure; routine heartbeats stay silent. */
  function reportSendSuccess(mode: 'initial' | 'heartbeat', position: Coords | null) {
    if (mode === 'initial' || heartbeatFailedRef.current) {
      const prefix = mode === 'initial' ? 'SOS sent to server' : 'SOS reconnected to server';
      addLog(
        'sos',
        position
          ? `${prefix} — ${position.lat.toFixed(5)}, ${position.lng.toFixed(5)}`
          : `${prefix} — no GPS fix (location unavailable)`,
      );
    }
    heartbeatFailedRef.current = false;
    lastSendOkAtRef.current = Date.now();
    lastSentHadLocationRef.current = position !== null;
    lastSentPositionRef.current = position;
  }

  /** POST /api/sos — creates the server SOS (best effort; BLE does not depend on it). */
  async function postCitizenSos(
    type: string,
    position: Coords | null,
    generation: number,
    mode: 'initial' | 'heartbeat' = 'initial',
  ) {
    const token = sessionTokenRef.current;
    if (!token) {
      reportSendFailure(mode, SIGN_IN_AGAIN_MSG);
      noteDetailsSend(null, false);
      void uploadSosPhoto(generation);
      return;
    }
    if (token.startsWith('offline-')) {
      // Offline/dev session: the server would reject it. Log once per SOS.
      if (mode === 'initial') {
        addLog('info', 'Offline session — SOS not sent to the server (Bluetooth still active)');
      }
      noteDetailsSend(null, false);
      return;
    }
    if (postInFlightRef.current) return;
    postInFlightRef.current = true;
    // What the citizen said they need, when they already said it.
    const details = detailsQueueRef.current.payload();

    // Use real coords if available; otherwise send null so the server stores
    // the SOS as "location unavailable" instead of a bogus 0,0 pin.
    const lat = position ? position.lat : null;
    const lng = position ? position.lng : null;

    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/sos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          clientId: clientIdRef.current,
          disasterType: type,
          lat,
          lng,
          ...detailsBody(details),
        }),
      });

      if (response.status === 401) {
        if (sosGenerationRef.current === generation) {
          reportSendFailure(mode, SIGN_IN_AGAIN_MSG);
          noteDetailsSend(details, false);
          // Shows a waiting photo as "retrying" (it goes up once a POST succeeds).
          void uploadSosPhoto(generation);
        }
        return;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = (await readJson(response)) as
        | { id?: unknown; ownerKey?: unknown; status?: unknown }
        | null;
      const id = typeof data?.id === 'string' ? data.id : null;
      const ownerKey = typeof data?.ownerKey === 'string' ? data.ownerKey : null;
      if (!id || !ownerKey) {
        throw new Error('SOS response missing id/ownerKey');
      }

      if (sosGenerationRef.current !== generation) {
        // Stopped (or restarted) while the POST was in flight: don't leave an
        // orphan SOS open on the server.
        void cancelServerSos(id, ownerKey, true);
        return;
      }

      sosIdRef.current = id;
      sosOwnerKeyRef.current = ownerKey;
      persistSos();
      reportSendSuccess(mode, position);
      noteDetailsSend(details, true);
      applyServerStatus(
        parseStatusPayload(data) ?? { status: 'active', rescuerName: null, assignedAt: null, rescuer: null },
        generation,
      );
      startStatusPolling(generation);
      // New server SOS (first send or re-created): it needs the photo too.
      void uploadSosPhoto(generation);
    } catch (error) {
      console.error('Failed to post citizen SOS GPS', error);
      if (sosGenerationRef.current === generation) {
        reportSendFailure(mode, 'Could not reach server to place SOS on web map (BLE still active)');
        noteDetailsSend(details, false);
        void uploadSosPhoto(generation);
      }
    } finally {
      postInFlightRef.current = false;
    }
  }

  /**
   * PUT /api/sos/:id — keeps the server SOS live and returns its status. Also
   * carries the citizen's need chips + description once they gave them.
   */
  async function putSosHeartbeat(
    type: string,
    position: Coords | null,
    generation: number,
    id: string,
    key: string,
  ) {
    const details = detailsQueueRef.current.payload();
    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/sos/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-SOS-Key': key },
        body: JSON.stringify({
          disasterType: type,
          lat: position ? position.lat : null,
          lng: position ? position.lng : null,
          ...detailsBody(details),
        }),
      });
      if (sosGenerationRef.current !== generation || sosIdRef.current !== id) return;

      if (response.status === 409) {
        // Resolved or cancelled on the server; it never reopens. Details that
        // did not reach it are dropped quietly.
        detailsQueueRef.current.drop();
        const payload = parseStatusPayload(await readJson(response));
        applyServerStatus(
          payload ?? { status: 'cancelled', rescuerName: null, assignedAt: null, rescuer: null },
          generation,
        );
        return;
      }
      if (response.status === 403 || response.status === 404) {
        // Server lost this SOS (e.g. database reset): create a fresh one now.
        clearSosCredentials();
        await postCitizenSos(type, position, generation, 'heartbeat');
        return;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      reportSendSuccess('heartbeat', position);
      noteDetailsSend(details, true);
      const payload = parseStatusPayload(await readJson(response));
      if (payload) applyServerStatus(payload, generation);
    } catch (error) {
      console.error('SOS heartbeat failed', error);
      if (sosGenerationRef.current === generation) {
        reportSendFailure('heartbeat', 'Could not reach server to place SOS on web map (BLE still active)');
        noteDetailsSend(details, false);
      }
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }

  /**
   * Heartbeat every 60 s while the server has the SOS, and sooner (at most every
   * 10 s) when the citizen moved 10 m or more from the position it has. While
   * the server does not have it (first POST failed, offline, last send failed)
   * retry every 15 s instead.
   */
  function startHeartbeat(type: string) {
    stopHeartbeat();
    const generation = sosGenerationRef.current;
    lastSendAttemptAtRef.current = Date.now();
    heartbeatTimerRef.current = setInterval(async () => {
      // Skip if the previous heartbeat is still in flight.
      if (heartbeatInFlightRef.current) return;
      const now = Date.now();
      const onServer = !!sosIdRef.current && !!sosOwnerKeyRef.current && !heartbeatFailedRef.current;
      // An SOS that reached the server without a location is updated as soon
      // as the phone has one, so its pin appears on the maps within ~15 s.
      const locationToSend = onServer && !lastSentHadLocationRef.current && coordsRef.current !== null;
      const moved = onServer && shouldSendMovedSos(
        lastSentPositionRef.current, coordsRef.current, lastSendOkAtRef.current, now,
      );
      if (onServer) {
        if (!locationToSend && !moved && now - lastSendOkAtRef.current < SOS_HEARTBEAT_MS - 1000) return;
      } else if (now - lastSendAttemptAtRef.current < SOS_RETRY_MS - 1000) {
        return;
      }
      heartbeatInFlightRef.current = true;
      lastSendAttemptAtRef.current = now;
      try {
        // The location watch already has a fresh fix for a move; otherwise ask
        // for one (bounded by SOS_FIX_TIMEOUT_MS).
        const position = moved && coordsRef.current ? coordsRef.current : await refreshCoords();
        // The SOS may have been stopped while waiting for GPS; don't re-create it.
        if (sosGenerationRef.current !== generation || !sosActiveRef.current) return;
        const id = sosIdRef.current;
        const key = sosOwnerKeyRef.current;
        if (id && key) {
          await putSosHeartbeat(type, position, generation, id, key);
        } else {
          await postCitizenSos(type, position, generation, 'heartbeat');
        }
        // Retry a photo that has not reached the current server SOS yet.
        void uploadSosPhoto(generation);
      } finally {
        heartbeatInFlightRef.current = false;
      }
    }, SOS_TICK_MS);
  }

  // Stop the timers on unmount.
  useEffect(() => () => {
    stopHeartbeat();
    stopStatusPolling();
  }, []);

  // ─── BLE beacon ───────────────────────────────────────────────────────────

  /** Runs a beacon operation after the ones before it, never two at once. */
  function runBleOp(op: () => Promise<void>): Promise<void> {
    bleOpsPendingRef.current += 1;
    const run = bleQueueRef.current
      .then(op)
      .finally(() => { bleOpsPendingRef.current -= 1; });
    bleQueueRef.current = run.catch(() => {});
    return run;
  }

  /**
   * Starts the beacon with the largest payload this phone accepts: the GPS
   * variants first when there is a `fix` (service UUID in the scan response),
   * then the plain ones. Must run inside runBleOp, with nothing broadcasting.
   */
  async function broadcastSosBeacon(
    type: string,
    generation: number,
    fix: BeaconFix | null,
  ): Promise<BeaconAttempt> {
    BLEAdvertiser.setCompanyId(SOS_COMPANY_ID);
    // Name + SOS button (+ position) in the beacon, so pods and rescuers know
    // who is calling, why and where. If a payload does not fit, try a smaller one.
    const name = beaconNameForUser(userRef.current);
    let gpsTried = false;
    for (const payload of sosBeaconPayloads(name, type, beaconSessionRef.current, fix)) {
      if (sosGenerationRef.current !== generation) return { outcome: 'stale' };
      const gps = beaconNeedsScanResponse(payload);
      gpsTried = gpsTried || gps;
      try {
        await withTimeout(
          BLEAdvertiser.broadcast(SOS_SERVICE_UUID, payload, {
            advertiseMode: 2,
            txPowerLevel: 3,
            includeDeviceName: false,
            includeTxPowerLevel: false,
            connectable: false,
            serviceUuidInScanResponse: gps,
          }),
          BLE_START_TIMEOUT_MS,
        );
        if (sosGenerationRef.current !== generation) {
          await BLEAdvertiser.stopBroadcast().catch(() => {});
          return { outcome: 'stale' };
        }
        return { outcome: 'sent', payload, gps, gpsRefused: gpsTried && !gps };
      } catch (error) {
        console.warn('BLE broadcast attempt failed', payload.length, error);
        // The library keeps a failed advertiser and would never answer a retry
        // with the same UUID; stopping clears it.
        await BLEAdvertiser.stopBroadcast().catch(() => {});
      }
    }
    return { outcome: 'failed' };
  }

  /** Records a beacon (re)start of this SOS, so it can be refreshed later. */
  function noteBeaconSent(generation: number, attempt: { gps: boolean; gpsRefused: boolean }, fix: BeaconFix | null) {
    beaconGenerationRef.current = generation;
    beaconStartedAtRef.current = Date.now();
    beaconFixRef.current = attempt.gps ? fix : null;
    if (attempt.gpsRefused) beaconGpsRefusedRef.current = true;
  }

  /**
   * Restarts the running beacon with the newest position when the citizen got
   * a first fix, moved 10 m or more, or the accuracy halved (at most every
   * 15 s), keeping the session byte: rescuers see the same SOS. A restart that
   * fails falls back down the payload list; if nothing starts, it is retried
   * every 15 s. Never overlaps another beacon operation.
   */
  async function refreshBeaconPosition() {
    const generation = sosGenerationRef.current;
    const type = sosTypeRef.current;
    if (!sosActiveRef.current || !type || beaconGenerationRef.current !== generation) return;
    if (bleOpsPendingRef.current > 0) return;
    const now = Date.now();
    const fix = beaconGpsRefusedRef.current ? null : beaconFixFrom(coordsRef.current, now);
    const due = beaconFailedRef.current
      ? now - beaconStartedAtRef.current >= BEACON_REFRESH_MIN_MS
      : !beaconGpsRefusedRef.current
        && shouldRefreshBeaconFix(beaconFixRef.current, fix, beaconStartedAtRef.current, now);
    if (!due) return;

    await runBleOp(async () => {
      if (sosGenerationRef.current !== generation || !sosActiveRef.current) return;
      const hadGps = beaconFixRef.current !== null;
      const wasFailed = beaconFailedRef.current;
      await BLEAdvertiser.stopBroadcast().catch(() => {});
      const attempt = await broadcastSosBeacon(type, generation, fix);
      if (attempt.outcome === 'stale' || sosGenerationRef.current !== generation) return;
      if (attempt.outcome === 'failed') {
        // Nothing is broadcasting now: try again in 15 s, whatever the position.
        beaconStartedAtRef.current = Date.now();
        beaconFixRef.current = null;
        if (!wasFailed) {
          beaconFailedRef.current = true;
          setBluetoothOn(false);
          addLog('info', 'BLE beacon stopped while updating its GPS — retrying (SOS still active via network)');
        }
        return;
      }
      beaconFailedRef.current = false;
      noteBeaconSent(generation, attempt, fix);
      if (wasFailed) setBluetoothOn(true);
      if (attempt.gpsRefused) {
        addLog('info', 'This phone could not put GPS in the BLE beacon — broadcasting without it');
      }
      // Moves are not logged; a beacon that gains GPS or comes back is.
      if (wasFailed || (attempt.gps && !hadGps)) {
        const label = beaconLabel(attempt.payload, type);
        addLog('sos', `BLE beacon broadcasting${label ? ` (${label})` : ''} — offline mesh active`);
      }
    });
  }

  // While the SOS is on, keep the beacon's position current.
  useEffect(() => {
    if (!sosActive) return;
    const timer = setInterval(() => {
      void refreshBeaconPosition().catch((error) => console.warn('BLE beacon refresh failed', error));
    }, BEACON_CHECK_MS);
    return () => clearInterval(timer);
  }, [sosActive]);

  /**
   * Starts the SOS. `resume` is an SOS saved on the phone before the app was
   * closed: it keeps its server id/key, so the same SOS continues on the map.
   */
  async function startBeacon(type: string, resume: SavedSos | null = null) {
    // 1. Activate SOS state immediately — gives instant UI feedback
    setSosActive(true);
    sosActiveRef.current = true;
    sosGenerationRef.current += 1;
    heartbeatFailedRef.current = false;
    // A new SOS starts with no server id/key/status.
    clearSosCredentials();
    lastStatusAtRef.current = 0;
    setSosServerStatus(null);
    setSosRescuerName(null);
    setSosRescuerPosition(null);
    clearSosPhoto();
    setDisasterType(type as DisasterType);
    sosTypeRef.current = type;
    sosOwnerIdRef.current = userIdRef.current;
    // The beacon of this SOS has not started yet.
    beaconFixRef.current = null;
    beaconGpsRefusedRef.current = false;
    beaconFailedRef.current = false;
    if (resume) {
      clientIdRef.current = resume.clientId;
      sosIdRef.current = resume.sosId;
      sosOwnerKeyRef.current = resume.ownerKey;
      sosStartedAtRef.current = resume.startedAt;
      beaconSessionRef.current = resume.beaconSession ?? null;
      addLog('sos', `SOS resumed after the app restarted — ${type.toUpperCase()} emergency`);
    } else {
      sosStartedAtRef.current = Date.now();
      beaconSessionRef.current = null;
      addLog('sos', `SOS started — ${type.toUpperCase()} emergency`);
    }
    // A new SOS has no details yet (never waits); a resumed one gets back what
    // the citizen said before the restart, so its first send carries it.
    const detailsReady = detailsQueueRef.current.begin(
      sosDetailsKey(clientIdRef.current, sosStartedAtRef.current),
      resume !== null,
    );
    if (beaconSessionRef.current === null) {
      // A new SOS gets a session byte unlike the last one this phone sent.
      const startGeneration = sosGenerationRef.current;
      const last = await loadJson<unknown>(LAST_BEACON_SESSION_KEY).catch(() => null);
      // Stopped (or started again) while reading: that call owns the SOS now.
      if (sosGenerationRef.current !== startGeneration) return;
      const session = newBeaconSession(isBeaconSession(last) ? last : null);
      beaconSessionRef.current = session;
      void saveJson(LAST_BEACON_SESSION_KEY, session);
    }
    persistSos();

    // 2. HTTP upload — works on Expo Go and native builds (no BLE required).
    // Runs alongside the BLE start below: waiting for a GPS fix must never hold
    // up the Bluetooth beacon, which is the only path when there is no internet.
    const generation = sosGenerationRef.current;
    void (async () => {
      const [position] = await Promise.all([refreshCoords(), detailsReady]);
      // Stopped while waiting for GPS — don't post or start the heartbeat.
      if (sosGenerationRef.current !== generation) return;
      const resumedId = sosIdRef.current;
      const resumedKey = sosOwnerKeyRef.current;
      if (resumedId && resumedKey) {
        // Same server SOS as before the restart: refresh it instead of creating one.
        startStatusPolling(generation);
        void putSosHeartbeat(type, position, generation, resumedId, resumedKey);
      } else {
        void postCitizenSos(type, position, generation);
      }
      // Keep the server-side SOS alive while the beacon is on.
      startHeartbeat(type);
    })();

    // 3. BLE broadcast — best-effort secondary channel for offline mesh. Queued
    // behind any beacon restart of an earlier SOS that is still running.
    await runBleOp(() => startSosBeaconBle(type, generation));
  }

  /** Starts the BLE beacon of the SOS `generation` (step 3 of startBeacon). */
  async function startSosBeaconBle(type: string, generation: number) {
    try {
      if (sosGenerationRef.current !== generation) return;
      if (
        !BLEAdvertiser ||
        typeof BLEAdvertiser.isActive !== 'function' ||
        typeof BLEAdvertiser.setCompanyId !== 'function' ||
        typeof BLEAdvertiser.broadcast !== 'function'
      ) {
        addLog('info', 'BLE not available in this build — SOS sent via network only');
        return;
      }

      if (Platform.OS === 'android' && Number(Platform.Version) >= 31) {
        const permissions = await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        ]);
        const denied = Object.values(permissions).some(
          (permission) => permission !== PermissionsAndroid.RESULTS.GRANTED,
        );
        if (denied) {
          addLog('info', 'BLE permission denied — SOS sent via network only');
          return;
        }
      }

      if (!(await BLEAdvertiser.isActive())) {
        addLog('info', 'Bluetooth off — SOS sent via network only');
        return;
      }

      // The position goes in the beacon when the phone already has one; a fix
      // that comes later is added by refreshBeaconPosition.
      const fix = beaconFixFrom(coordsRef.current, Date.now());
      const attempt = await broadcastSosBeacon(type, generation, fix);
      if (attempt.outcome === 'stale') return;
      if (attempt.outcome === 'failed') throw new Error('every beacon payload was refused');
      noteBeaconSent(generation, attempt, fix);
      setBluetoothOn(true);
      const label = beaconLabel(attempt.payload, type);
      addLog('sos', `BLE beacon broadcasting${label ? ` (${label})` : ''} — offline mesh active`);
      if (attempt.gpsRefused) {
        addLog('info', 'This phone could not put GPS in the BLE beacon — broadcasting without it');
      }
    } catch (error) {
      console.error('BLE broadcast failed (SOS still active via network)', error);
      addLog('info', 'BLE broadcast failed — SOS active via network only');
    }
  }

  /**
   * Stops the beacon on this phone (state, heartbeat, BLE) without telling the
   * server. Returns false when BLE could not confirm the stop.
   */
  async function stopLocalBeacon(): Promise<boolean> {
    setSosActive(false);
    sosActiveRef.current = false;
    sosGenerationRef.current += 1;
    sosTypeRef.current = null;
    void removeJson(SAVED_SOS_KEY);
    stopHeartbeat();
    clearSosPhoto();
    void rescueAlertsRef.current.end();
    // The SOS ended: details still waiting are dropped.
    detailsQueueRef.current.end();
    setSosRescuerPosition(null);
    setDisasterType(null);
    setBluetoothOn(false);

    try {
      if (BLEAdvertiser && typeof BLEAdvertiser.stopBroadcast === 'function') {
        await BLEAdvertiser.stopBroadcast();
      }
      return true;
    } catch (error) {
      console.error('BLE stop failed', error);
      return false;
    }
  }

  /** User stopped the SOS: stop locally and cancel it on the server. */
  async function stopBeacon() {
    const id = sosIdRef.current;
    const key = sosOwnerKeyRef.current;
    setSosServerStatus(null);
    setSosRescuerName(null);

    // Stop first: clearing the credentials while the SOS still counts as on
    // would save it again, and a restart could bring it back.
    const localStop = stopLocalBeacon();
    clearSosCredentials();
    // A POST still in flight is cleaned up by its generation check.
    if (id && key) void cancelServerSos(id, key);
    const bleStopped = await localStop;
    addLog('info', bleStopped ? 'SOS beacon stopped' : 'SOS stopped (BLE stop confirmation unavailable)');
  }

  function dismissSosStatus() {
    if (sosServerStatus !== 'resolved' && sosServerStatus !== 'cancelled') return;
    setSosServerStatus(null);
    setSosRescuerName(null);
    setSosRescuerPosition(null);
  }

  return (
    <AppStateContext.Provider
      value={{
        sosActive, disasterType, bluetoothOn, gpsLocked, gpsStatus, coords, log,
        sosServerStatus, sosRescuerName, sosRescuerPosition, sosPhotoStatus, sosPhotoUri,
        sosDetails, startBeacon, stopBeacon, attachSosPhoto, sendSosDetails, dismissSosStatus,
      }}
    >
      {children}
    </AppStateContext.Provider>
  );
}

export function useAppState() {
  const ctx = useContext(AppStateContext);
  if (!ctx) throw new Error('useAppState must be used inside AppStateProvider');
  return ctx;
}

function nowLabel() {
  const d = new Date();
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
