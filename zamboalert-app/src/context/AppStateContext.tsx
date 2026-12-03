// src/context/AppStateContext.tsx
import React, { createContext, useContext, useEffect, useRef, useState, ReactNode } from 'react';
import { Alert, PermissionsAndroid, Platform } from 'react-native';
import * as Location from 'expo-location';
const BLEAdvertiser = require('react-native-ble-advertiser') as typeof import('react-native-ble-advertiser');

import { API_BASE_URL } from '../config';
import { useAuth } from './AuthContext';
import { isCitizenSessionRejected } from '../services/citizenSession';
import { putSosPhoto, PhotoUploadOutcome, SosPhoto } from '../services/sosPhotoUpload';

const SOS_SERVICE_UUID = 'fef10001-7b82-4b93-b2c2-0f81ea3300a1';
// The server hides an SOS from the live map 10 min after its last heartbeat;
// re-send well inside that.
const SOS_HEARTBEAT_MS = 60_000;
// How often to ask the server whether a rescuer was assigned / the SOS resolved.
const SOS_STATUS_POLL_MS = 15_000;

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
};

type AppStateContextType = {
  sosActive: boolean;
  disasterType: DisasterType;
  bluetoothOn: boolean;
  gpsLocked: boolean;
  coords: Coords | null;
  log: LogEntry[];
  /** Server-side state of the current/last SOS; null when none is known. */
  sosServerStatus: SosServerStatus | null;
  /** Name of the rescuer assigned to the SOS, when the server reports one. */
  sosRescuerName: string | null;
  /** Whether the SOS photo has reached the server. */
  sosPhotoStatus: SosPhotoStatus;
  /** Local URI of the photo attached to the active SOS, for preview. */
  sosPhotoUri: string | null;
  startBeacon: (type: string) => Promise<void>;
  stopBeacon: () => Promise<void>;
  /** Attaches a photo to the active SOS and sends it to the server. */
  attachSosPhoto: (photo: SosPhoto) => void;
  /** Clears a resolved/cancelled status so its banner goes away. */
  dismissSosStatus: () => void;
};

const AppStateContext = createContext<AppStateContextType | null>(null);

function createClientId() {
  return `phone-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseStatusPayload(data: unknown): SosStatusPayload | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as { status?: unknown; rescuerName?: unknown };
  if (typeof raw.status !== 'string' || !SOS_STATUSES.includes(raw.status as SosServerStatus)) {
    return null;
  }
  const name = typeof raw.rescuerName === 'string' && raw.rescuerName.trim()
    ? raw.rescuerName.trim()
    : null;
  return { status: raw.status as SosServerStatus, rescuerName: name };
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
  const [gpsLocked, setGpsLocked]       = useState(false);
  const [coords, setCoords]             = useState<Coords | null>(null);
  const [sosServerStatus, setSosServerStatus] = useState<SosServerStatus | null>(null);
  const [sosRescuerName, setSosRescuerName]   = useState<string | null>(null);
  const [sosPhotoStatus, setSosPhotoStatus]   = useState<SosPhotoStatus>('none');
  const [sosPhotoUri, setSosPhotoUri]         = useState<string | null>(null);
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
  const sessionTokenRef      = useRef<string | null>(session?.token ?? null);
  // Server SOS credentials (memory only; the ownerKey is returned once).
  const sosIdRef             = useRef<string | null>(null);
  const sosOwnerKeyRef       = useRef<string | null>(null);
  const postInFlightRef      = useRef(false);
  const pollTimerRef         = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollInFlightRef      = useRef(false);
  const lastStatusAtRef      = useRef(0);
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
    sessionTokenRef.current = session?.token ?? null;
  }, [session]);

  // A saved login can outlive its account or the server's signing key. Rescuers
  // are checked by their own session guard.
  useEffect(() => {
    const token = session?.token;
    if (user?.role !== 'citizen' || !token || token.startsWith('offline-')) return;
    let active = true;
    void isCitizenSessionRejected(token).then((rejected) => {
      // Never sign out during an SOS: the controls to stop the beacon would disappear.
      if (!active || !rejected || sosActiveRef.current) return;
      logout();
      Alert.alert('Signed out', 'Your session has ended. Please sign in again.');
    });
    return () => {
      active = false;
    };
  }, [session?.token]);

  // Keep the position fresh while the app is open (a fix every ~10 s or 10 m),
  // so the Status screen never shows a position from app start.
  useEffect(() => {
    let sub: Location.LocationSubscription | null = null;
    let cancelled = false;
    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted' || cancelled) return;
        const first = await Location.getCurrentPositionAsync({});
        if (cancelled) return;
        setCoords(toCoords(first));
        setGpsLocked(true);
        const watcher = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Balanced,
            timeInterval: 10000,
            distanceInterval: 10,
          },
          (pos) => {
            setCoords(toCoords(pos));
            setGpsLocked(true);
          },
        );
        if (cancelled) watcher.remove();
        else sub = watcher;
      } catch (e) {
        if (!cancelled && !coordsRef.current) setGpsLocked(false);
      }
    })();
    return () => {
      cancelled = true;
      sub?.remove();
    };
  }, []);

  function addLog(type: LogEntry['type'], message: string) {
    setLog((prev) => [{ id: String(Date.now()), type, message, time: nowLabel() }, ...prev]);
  }

  async function refreshCoords(): Promise<Coords | null> {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') return coordsRef.current;
      const pos = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      const next = toCoords(pos);
      coordsRef.current = next;
      setCoords(next);
      setGpsLocked(true);
      return next;
    } catch {
      return coordsRef.current;
    }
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
  }

  /** Poll GET /api/sos/:id/status every 15 s while this SOS is open. */
  function startStatusPolling(generation: number) {
    stopStatusPolling();
    const timer = setInterval(async () => {
      if (sosGenerationRef.current !== generation) {
        // Only ever clear this timer, never a newer SOS's one.
        clearInterval(timer);
        if (pollTimerRef.current === timer) pollTimerRef.current = null;
        return;
      }
      const id = sosIdRef.current;
      const key = sosOwnerKeyRef.current;
      if (!id || !key) return;
      // Never overlap with another status request or a heartbeat.
      if (pollInFlightRef.current || heartbeatInFlightRef.current) return;
      // A heartbeat already brought a fresh status within this interval
      // (1 s slack so timer jitter doesn't skip every other poll).
      if (Date.now() - lastStatusAtRef.current < SOS_STATUS_POLL_MS - 1000) return;

      pollInFlightRef.current = true;
      try {
        const response = await fetch(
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
    }, SOS_STATUS_POLL_MS);
    pollTimerRef.current = timer;
  }

  /** Apply a status object from the server (heartbeat, poll or 409). */
  function applyServerStatus(payload: SosStatusPayload, generation: number) {
    if (sosGenerationRef.current !== generation) return;
    lastStatusAtRef.current = Date.now();

    if (payload.status === 'resolved') {
      clearSosCredentials();
      setSosServerStatus('resolved');
      setSosRescuerName(payload.rescuerName);
      void stopLocalBeacon();
      addLog('info', 'Your SOS was marked resolved by the barangay');
      return;
    }

    if (payload.status === 'cancelled') {
      // Closed on the server (e.g. replaced by a newer SOS from this account).
      // Stop syncing; the local Bluetooth beacon keeps running.
      clearSosCredentials();
      stopHeartbeat();
      // With no server SOS left, a photo that never arrived can't be delivered.
      if (sosPhotoSentToRef.current === null) failSosPhoto(generation, 'SOS closed on the server');
      setSosServerStatus(null);
      setSosRescuerName(null);
      addLog('info', 'SOS was closed on the server (Bluetooth still active)');
      return;
    }

    setSosServerStatus(payload.status);
    setSosRescuerName(payload.rescuerName);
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
    setSosPhotoUri(photo.uri);
    if (!photo.base64) {
      failSosPhoto(generation, 'no image data');
      return;
    }
    void uploadSosPhoto(generation);
  }

  // ─── Server calls ─────────────────────────────────────────────────────────

  /** DELETE /api/sos/:id — citizen cancels the SOS on the server. */
  async function deleteServerSos(id: string, key: string, quiet = false) {
    try {
      const response = await fetch(`${API_BASE_URL}/api/sos/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-SOS-Key': key },
      });
      // 404: the server already forgot it, which is the outcome we want.
      if (!response.ok && response.status !== 404) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (!quiet) addLog('info', 'Phone GPS SOS cleared from map');
    } catch (error) {
      console.error('Failed to clear citizen SOS', error);
      if (!quiet) addLog('info', 'Could not clear SOS pin on server (beacon stopped locally)');
    }
  }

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
      void uploadSosPhoto(generation);
      return;
    }
    if (token.startsWith('offline-')) {
      // Offline/dev session: the server would reject it. Log once per SOS.
      if (mode === 'initial') {
        addLog('info', 'Offline session — SOS not sent to the server (Bluetooth still active)');
      }
      return;
    }
    if (postInFlightRef.current) return;
    postInFlightRef.current = true;

    // Use real coords if available; otherwise send null so the server stores
    // the SOS as "location unavailable" instead of a bogus 0,0 pin.
    const lat = position ? position.lat : null;
    const lng = position ? position.lng : null;

    try {
      const response = await fetch(`${API_BASE_URL}/api/sos`, {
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
        }),
      });

      if (response.status === 401) {
        if (sosGenerationRef.current === generation) {
          reportSendFailure(mode, SIGN_IN_AGAIN_MSG);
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
        void deleteServerSos(id, ownerKey, true);
        return;
      }

      sosIdRef.current = id;
      sosOwnerKeyRef.current = ownerKey;
      reportSendSuccess(mode, position);
      applyServerStatus(
        parseStatusPayload(data) ?? { status: 'active', rescuerName: null },
        generation,
      );
      startStatusPolling(generation);
      // New server SOS (first send or re-created): it needs the photo too.
      void uploadSosPhoto(generation);
    } catch (error) {
      console.error('Failed to post citizen SOS GPS', error);
      if (sosGenerationRef.current === generation) {
        reportSendFailure(mode, 'Could not reach server to place SOS on web map (BLE still active)');
        void uploadSosPhoto(generation);
      }
    } finally {
      postInFlightRef.current = false;
    }
  }

  /** PUT /api/sos/:id — keeps the server SOS live and returns its status. */
  async function putSosHeartbeat(
    type: string,
    position: Coords | null,
    generation: number,
    id: string,
    key: string,
  ) {
    try {
      const response = await fetch(`${API_BASE_URL}/api/sos/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-SOS-Key': key },
        body: JSON.stringify({
          disasterType: type,
          lat: position ? position.lat : null,
          lng: position ? position.lng : null,
        }),
      });
      if (sosGenerationRef.current !== generation || sosIdRef.current !== id) return;

      if (response.status === 409) {
        // Resolved or cancelled on the server; it never reopens.
        const payload = parseStatusPayload(await readJson(response));
        applyServerStatus(payload ?? { status: 'cancelled', rescuerName: null }, generation);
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
      const payload = parseStatusPayload(await readJson(response));
      if (payload) applyServerStatus(payload, generation);
    } catch (error) {
      console.error('SOS heartbeat failed', error);
      if (sosGenerationRef.current === generation) {
        reportSendFailure('heartbeat', 'Could not reach server to place SOS on web map (BLE still active)');
      }
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }

  /** Heartbeat every 60 s; retries the initial POST if it never succeeded. */
  function startHeartbeat(type: string) {
    stopHeartbeat();
    const generation = sosGenerationRef.current;
    heartbeatTimerRef.current = setInterval(async () => {
      // Skip if the previous heartbeat is still in flight.
      if (heartbeatInFlightRef.current) return;
      heartbeatInFlightRef.current = true;
      try {
        const position = await refreshCoords();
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
    }, SOS_HEARTBEAT_MS);
  }

  // Stop the timers on unmount.
  useEffect(() => () => {
    stopHeartbeat();
    stopStatusPolling();
  }, []);

  async function startBeacon(type: string) {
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
    clearSosPhoto();
    setDisasterType(type as DisasterType);
    addLog('sos', `SOS started — ${type.toUpperCase()} emergency`);

    // 2. HTTP upload — works on Expo Go and native builds (no BLE required)
    const generation = sosGenerationRef.current;
    const position = await refreshCoords();
    // Stopped while waiting for GPS — don't post or start the heartbeat.
    if (sosGenerationRef.current !== generation) return;
    void postCitizenSos(type, position, generation);
    // Keep the server-side SOS alive while the beacon is on.
    startHeartbeat(type);

    // 3. BLE broadcast — best-effort secondary channel for offline mesh
    try {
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

      BLEAdvertiser.setCompanyId(0xffff);
      await BLEAdvertiser.broadcast(SOS_SERVICE_UUID, [], {
        advertiseMode: 2,
        txPowerLevel: 3,
        includeDeviceName: false,
        includeTxPowerLevel: false,
        connectable: false,
      });
      setBluetoothOn(true);
      addLog('sos', 'BLE beacon broadcasting — offline mesh active');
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
    stopHeartbeat();
    clearSosPhoto();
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
    clearSosCredentials();
    setSosServerStatus(null);
    setSosRescuerName(null);

    const localStop = stopLocalBeacon();
    // A POST still in flight is cleaned up by its generation check.
    if (id && key) void deleteServerSos(id, key);
    const bleStopped = await localStop;
    addLog('info', bleStopped ? 'SOS beacon stopped' : 'SOS stopped (BLE stop confirmation unavailable)');
  }

  function dismissSosStatus() {
    if (sosServerStatus !== 'resolved' && sosServerStatus !== 'cancelled') return;
    setSosServerStatus(null);
    setSosRescuerName(null);
  }

  return (
    <AppStateContext.Provider
      value={{
        sosActive, disasterType, bluetoothOn, gpsLocked, coords, log,
        sosServerStatus, sosRescuerName, sosPhotoStatus, sosPhotoUri,
        startBeacon, stopBeacon, attachSosPhoto, dismissSosStatus,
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
