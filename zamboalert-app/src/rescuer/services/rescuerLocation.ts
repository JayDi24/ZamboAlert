import { API_BASE_URL } from '../../config';
import { LAST_KNOWN_MAX_AGE_MS } from '../../services/phoneLocation';

export interface RescuerCoords {
  lat: number;
  lng: number;
  accuracy: number | null;
  /** Direction of travel or phone facing, degrees from north; null when unknown. */
  heading?: number | null;
  /** GPS speed in m/s; null when unknown. */
  speed?: number | null;
  /**
   * When this live fix reached the app, by the phone's own clock (Date.now()).
   * Absent or null for the phone's cached position, which is shown on the own
   * map but never uploaded. The upload sends the fix's age measured from it
   * (`ageMs`), so a phone clock that is minutes off does not matter.
   */
  receivedAt?: number | null;
}

/** A live fix ready to upload. */
export type RescuerUploadFix = RescuerCoords & { receivedAt: number };

/**
 * Outcome of one location upload.
 * - ok:           200, location received (the server keeps the newest fix)
 * - unauthorized: 401, token invalid/expired; caller should stop using this token
 * - no_profile:   404, logged-in user has no rescuer profile
 * - rejected:     400, the server refused this fix (e.g. older than 10 min); do not send it again
 * - error:        network failure or any other status; the same fix may be sent again
 */
export type RescuerLocationResult = 'ok' | 'unauthorized' | 'no_profile' | 'rejected' | 'error';

/** How often the upload loop looks at the latest fix. */
export const LOCATION_CHECK_INTERVAL_MS = 3000;
/** With no newer fix, the last one is sent again this often, so the rescuer stays online (server: 60 s). */
export const LOCATION_KEEPALIVE_MS = 15_000;
/** A fix older than this is not sent at all (the server refuses fixes over 10 min old). */
export const LOCATION_MAX_UPLOAD_AGE_MS = 9 * 60_000;

/** The live fix in `coords`, or null for no position or the phone's cached position. */
export function uploadFixFrom(coords: RescuerCoords | null | undefined): RescuerUploadFix | null {
  if (!coords) return null;
  const { receivedAt } = coords;
  if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt)) return null;
  if (!Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) return null;
  return { ...coords, receivedAt };
}

/** What the upload loop does on a tick. */
export type LocationUploadDecision = 'send' | 'skip';

/**
 * Upload rule for one tick (`now` in ms since 1970):
 * - nothing to send, or the fix is older than 9 min (GPS gave nothing new): skip;
 * - the fix the server refused (`rejectedAt`, its receivedAt): skip;
 * - a fix newer than the last one sent: send;
 * - the SOS the rescuer heads to (`targetSosId`) differs from the last one sent: send;
 * - else the last fix again once 15 s passed since the last send: send.
 */
export function locationUploadDecision(
  fix: { receivedAt: number } | null,
  lastSent: { receivedAt: number; at: number; targetSosId?: string | null } | null,
  now: number,
  rejectedAt: number | null = null,
  targetSosId: string | null = null,
): LocationUploadDecision {
  if (!fix) return 'skip';
  if (now - fix.receivedAt > LOCATION_MAX_UPLOAD_AGE_MS) return 'skip';
  if (rejectedAt !== null && fix.receivedAt <= rejectedAt) return 'skip';
  if (!lastSent || fix.receivedAt > lastSent.receivedAt) return 'send';
  if ((lastSent.targetSosId ?? null) !== normalizeTargetSosId(targetSosId)) return 'send';
  return now - lastSent.at >= LOCATION_KEEPALIVE_MS ? 'send' : 'skip';
}

/** The server's limit for `targetSosId`. */
const MAX_TARGET_SOS_ID_LENGTH = 64;

/**
 * The server SOS id the rescuer is heading to, as sent: trimmed, or null when
 * there is none (or it is not a string of 1-64 chars, which the server refuses).
 */
export function normalizeTargetSosId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id && id.length <= MAX_TARGET_SOS_ID_LENGTH ? id : null;
}

const inRangeOrNull = (value: number | null | undefined, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;

/** The server's limit for `ageMs`. */
const MAX_AGE_MS = 600_000;

/**
 * POST body for one fix at `now` (phone clock, ms). `ageMs` is how old the fix
 * is now, so a keep-alive resend carries the larger age. Values the server
 * would refuse are sent as null (iOS reports -1 for an unknown heading or
 * speed), so they never cost the whole fix. `targetSosId` is the server SOS
 * the rescuer picked and has a route to (the dashboard draws that route);
 * null clears it.
 */
export function locationUploadBody(fix: RescuerUploadFix, now: number, targetSosId: string | null = null) {
  const heading = inRangeOrNull(fix.heading, 0, Number.MAX_VALUE);
  return {
    lat: fix.lat,
    lng: fix.lng,
    accuracy: inRangeOrNull(fix.accuracy, 0, 10000),
    heading: heading === null ? null : heading % 360,
    speed: inRangeOrNull(fix.speed, 0, 200),
    ageMs: Math.min(MAX_AGE_MS, Math.max(0, Math.round(now - fix.receivedAt))),
    targetSosId: normalizeTargetSosId(targetSosId),
  };
}

/**
 * Outcome of a session check.
 * - active:  account still exists and is approved
 * - revoked: 401; account deleted, un-approved, or token expired (sign out)
 * - unknown: offline, server error, or anything else (keep the session)
 */
export type RescuerSessionResult =
  | { status: 'active' }
  | { status: 'revoked'; message: string }
  | { status: 'unknown' };

/**
 * GET /api/rescuers/me/session. Never throws.
 */
export async function checkRescuerSession(token: string): Promise<RescuerSessionResult> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/rescuers/me/session`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    if (response.ok) return { status: 'active' };
    if (response.status === 401) {
      const data: unknown = await response.json().catch(() => null);
      const message =
        data && typeof (data as { message?: unknown }).message === 'string'
          ? (data as { message: string }).message
          : 'Your session has ended. Please sign in again.';
      return { status: 'revoked', message };
    }
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

/**
 * POST one live GPS fix of the rescuer to the backend.
 * Never throws: failures are reported through the returned result.
 */
export async function postRescuerLocation(
  token: string,
  fix: RescuerUploadFix,
  targetSosId: string | null = null,
  now: () => number = Date.now,
): Promise<RescuerLocationResult> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/rescuers/me/location`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(locationUploadBody(fix, now(), targetSosId)),
    });
    if (response.ok) return 'ok';
    if (response.status === 401) return 'unauthorized';
    if (response.status === 404) return 'no_profile';
    if (response.status === 400) {
      console.warn('Rescuer location upload refused (400); this fix is not sent again.');
      return 'rejected';
    }
    console.warn(`Rescuer location upload failed (${response.status}).`);
    return 'error';
  } catch (error) {
    console.warn('Rescuer location upload failed', error);
    return 'error';
  }
}

// ── Phone GPS for the rescuer map ────────────────────────────────────────────
// Kept free of expo imports so it can be tested with node; useRescuerGps passes
// in the expo-location calls.

/** One position from the phone. */
export interface GpsPosition {
  lat: number;
  lng: number;
  accuracy: number | null;
  heading: number | null;
  speed: number | null;
  /** When the phone took the fix (ms since 1970). */
  timestamp: number;
}

/** 'navigating' asks for faster, more precise fixes. */
export type GpsMode = 'normal' | 'navigating';

export interface RescuerGpsDeps {
  /** Permission state, without a prompt. */
  getPermission(): Promise<{ granted: boolean; canAskAgain: boolean }>;
  /** Shows the system prompt. May never settle if another prompt (Bluetooth) opened at the same time. */
  requestPermission(): Promise<{ granted: boolean }>;
  /** The phone's Location switch. */
  servicesEnabled(): Promise<boolean>;
  /** The phone's cached position (from any app), or null. */
  lastKnown(): Promise<GpsPosition | null>;
  /**
   * Starts a position watch. `allowSettingsDialog` lets Android ask to turn
   * Location (or its accuracy mode) on; only the first try may ask.
   */
  watch(
    mode: GpsMode,
    allowSettingsDialog: boolean,
    onFix: (pos: GpsPosition) => void,
  ): Promise<{ remove(): void }>;
  now?(): number;
}

export interface RescuerGpsHandlers {
  /** A position to show; `fresh` is false for the phone's cached position. */
  onPosition(pos: GpsPosition, fresh: boolean): void;
  /** The permission was refused. Called at most once. */
  onDenied(): void;
  /** Starting the watch failed; the next start() tries again. */
  onError?(error: unknown): void;
}

export interface RescuerGpsWatch {
  /** Starts the watch if it is not running. Safe to call often (timer, app back in front). */
  start(): Promise<void>;
  /** Switches between normal and navigation fixes; restarts the watch. */
  setMode(mode: GpsMode): void;
  stop(): void;
}

/**
 * Keeps one position watch running for the rescuer's own marker.
 * - Until the first fresh fix it shows the phone's cached position (at most
 *   LAST_KNOWN_MAX_AGE_MS old): a first fix indoors or with no internet can
 *   take minutes or never come.
 * - A failed start (permission prompt lost or refused, Location off, settings
 *   dialog refused, watch error) is not final: every start() tries again.
 *   The permission prompt is shown at most once, and the settings dialog only
 *   on the first try.
 */
export function createRescuerGpsWatch(
  deps: RescuerGpsDeps,
  handlers: RescuerGpsHandlers,
  initialMode: GpsMode = 'normal',
): RescuerGpsWatch {
  const now = deps.now ?? Date.now;
  let mode = initialMode;
  let stopped = false;
  let subscription: { remove(): void } | null = null;
  let starting = false;
  // Bumped by setMode/stop: a start or a fix from before then is dropped.
  let generation = 0;
  let watchTries = 0;
  let asked = false;
  let deniedSent = false;
  let gotFresh = false;
  let shownCacheAt = 0;

  const notifyDenied = () => {
    if (deniedSent || stopped) return;
    deniedSent = true;
    handlers.onDenied();
  };

  // The prompt is not awaited: if its answer is lost, the next start() still
  // finds the permission granted and goes on.
  const askOnce = (canAskAgain: boolean) => {
    if (asked) return;
    asked = true;
    if (!canAskAgain) {
      notifyDenied();
      return;
    }
    deps.requestPermission().then(
      (result) => {
        if (stopped) return;
        if (result.granted) void start();
        else notifyDenied();
      },
      () => {},
    );
  };

  const showCached = async () => {
    if (gotFresh) return;
    let pos: GpsPosition | null = null;
    try {
      pos = await deps.lastKnown();
    } catch {
      pos = null;
    }
    if (!pos || stopped || gotFresh) return;
    if (!Number.isFinite(pos.timestamp) || now() - pos.timestamp > LAST_KNOWN_MAX_AGE_MS) return;
    if (pos.timestamp <= shownCacheAt) return;
    shownCacheAt = pos.timestamp;
    handlers.onPosition(pos, false);
  };

  async function start(): Promise<void> {
    if (stopped || starting) return;
    if (subscription) {
      // Watching, but no fix yet: another app may have put a newer position in the cache.
      await showCached();
      return;
    }
    starting = true;
    const gen = generation;
    const isCurrent = () => !stopped && gen === generation;
    try {
      const permission = await deps.getPermission();
      if (!isCurrent()) return;
      if (!permission.granted) {
        askOnce(permission.canAskAgain);
        return;
      }
      await showCached();
      if (!isCurrent()) return;
      const firstTry = watchTries === 0;
      // Later tries never open the settings dialog again: they wait for Location to be on.
      if (!firstTry && !(await deps.servicesEnabled())) return;
      if (!isCurrent()) return;
      watchTries += 1;
      const sub = await deps.watch(mode, firstTry, (pos) => {
        if (stopped || gen !== generation) return;
        gotFresh = true;
        handlers.onPosition(pos, true);
      });
      if (!isCurrent()) {
        sub.remove();
        return;
      }
      subscription = sub;
    } catch (error) {
      if (!stopped) handlers.onError?.(error);
    } finally {
      starting = false;
      // The mode changed while this start ran: start again with the new mode.
      if (!stopped && gen !== generation) void start();
    }
  }

  function setMode(next: GpsMode) {
    if (stopped || next === mode) return;
    mode = next;
    generation += 1;
    subscription?.remove();
    subscription = null;
    void start();
  }

  function stop() {
    stopped = true;
    generation += 1;
    subscription?.remove();
    subscription = null;
  }

  return { start, setMode, stop };
}
