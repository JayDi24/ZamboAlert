// Backup calls: a rescuer asks other rescuers to come and help
// (/api/backup-calls). The requests and the shape of a call. No React Native
// imports, so it can be tested with plain `node --test`.
import { API_BASE_URL } from '../../config';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';

/** A read that takes longer gives up, so a dead link fails fast and the next poll runs. */
export const BACKUP_LIST_TIMEOUT_MS = 10_000;

const OFFLINE_MESSAGE = 'No connection. Try again when you have signal.';
const ERROR_MESSAGE = 'Could not reach the server. Try again.';

export interface BackupCaller {
  rescuerId: number | null;
  name: string;
  /** Stays after the caller goes offline; `locatedAt` says how old it is. Null when never known. */
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  locatedAt: string | null;
  online: boolean;
}

export type BackupResponderState = 'coming' | 'arrived';

export interface BackupResponder {
  rescuerId: number | null;
  name: string;
  state: BackupResponderState;
  sentByOfficial: boolean;
  online: boolean;
  /** Null unless online. */
  lat: number | null;
  lng: number | null;
}

/** backup: more hands needed. sos: the rescuer is trapped or hurt. */
export type BackupKind = 'backup' | 'sos';

export interface BackupCall {
  id: string;
  kind: BackupKind;
  /** people | medical | equipment | transport; 'sos' for a rescuer SOS. */
  reason: string;
  /** 0 for a rescuer SOS: no head count, nobody is refused as "full". */
  peopleNeeded: number;
  note: string | null;
  sosId: string | null;
  status: 'open' | 'closed';
  createdAt: string;
  caller: BackupCaller;
  responders: BackupResponder[];
  /** Made by this rescuer. */
  mine: boolean;
  /** This rescuer's own part in it; a closed call keeps it, so look at `status` first. */
  myState: BackupResponderState | null;
}

/** Body of POST /api/backup-calls. */
export interface BackupCallBody {
  id: string;
  /** Sent only for a rescuer SOS; absent = backup. */
  kind?: 'sos';
  reason: string;
  peopleNeeded: number;
  note?: string;
  sosId?: string;
  lat?: number;
  lng?: number;
  /** Age of the position (ms) at the moment of sending. */
  ageMs?: number;
}

/**
 * Outcome of one request about a call. Never thrown.
 * - ok:           the call as the server has it now
 * - conflict:     409; `code` for the app, `message` for the person, and the
 *                 rescuer's other open call for `already_open`
 * - invalid:      400, the server will never accept this call
 * - not_found:    404, no such call (or an older server without backup calls)
 * - unauthorized: 401
 * - offline:      no network or timeout: it may or may not have arrived
 * - error:        any other answer
 */
export type BackupResult =
  | { status: 'ok'; call: BackupCall }
  | { status: 'conflict'; code: string; message: string; call: BackupCall | null }
  | { status: 'invalid' | 'not_found' | 'unauthorized' | 'offline' | 'error'; message: string };

export type BackupListResult =
  | { status: 'ok'; calls: BackupCall[] }
  | { status: 'not_found' | 'unauthorized' | 'offline' | 'error' };

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const stateOrNull = (value: unknown): BackupResponderState | null =>
  value === 'coming' || value === 'arrived' ? value : null;

/** Latitude and longitude together, or both null. */
function position(raw: Record<string, unknown>): { lat: number | null; lng: number | null } {
  const lat = finiteOrNull(raw.lat);
  const lng = finiteOrNull(raw.lng);
  return lat === null || lng === null ? { lat: null, lng: null } : { lat, lng };
}

function parseResponder(value: unknown): BackupResponder | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const state = stateOrNull(raw.state);
  if (!state) return null;
  return {
    rescuerId: finiteOrNull(raw.rescuerId),
    name: textOrNull(raw.name) ?? 'Rescuer',
    state,
    sentByOfficial: raw.sentByOfficial === true,
    online: raw.online === true,
    ...position(raw),
  };
}

/** One call from the server (or saved on the phone), or null when it is something else. */
export function parseBackupCall(value: unknown): BackupCall | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const id = textOrNull(raw.id);
  const reason = textOrNull(raw.reason);
  if (!id || !reason || (raw.status !== 'open' && raw.status !== 'closed')) return null;
  if (!raw.caller || typeof raw.caller !== 'object') return null;
  const caller = raw.caller as Record<string, unknown>;
  const kind: BackupKind = raw.kind === 'sos' ? 'sos' : 'backup';
  return {
    id,
    kind,
    reason,
    peopleNeeded: kind === 'sos' ? 0 : Math.max(1, finiteOrNull(raw.peopleNeeded) ?? 1),
    note: textOrNull(raw.note),
    sosId: textOrNull(raw.sosId),
    status: raw.status,
    createdAt: textOrNull(raw.createdAt) ?? '',
    caller: {
      rescuerId: finiteOrNull(caller.rescuerId),
      name: textOrNull(caller.name) ?? 'Rescuer',
      ...position(caller),
      accuracy: finiteOrNull(caller.accuracy),
      locatedAt: textOrNull(caller.locatedAt),
      online: caller.online === true,
    },
    responders: (Array.isArray(raw.responders) ? raw.responders : [])
      .map(parseResponder)
      .filter((r): r is BackupResponder => r !== null),
    mine: raw.mine === true,
    myState: stateOrNull(raw.myState),
  };
}

const headers = (token: string) => ({ Accept: 'application/json', Authorization: `Bearer ${token}` });

async function backupRequest(token: string, path: string, body: unknown): Promise<BackupResult> {
  let response: Response;
  let data: Record<string, unknown>;
  try {
    response = await fetchWithTimeout(`${API_BASE_URL}/api/backup-calls${path}`, {
      method: 'POST',
      headers: { ...headers(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { status: 'offline', message: OFFLINE_MESSAGE };
  }
  try {
    const json: unknown = await response.json();
    data = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  } catch {
    data = {};
  }
  const message = textOrNull(data.message);
  const call = parseBackupCall(data.call);
  if (response.ok) {
    // Without a call it is not our server's answer (a Wi-Fi sign-in page, for example).
    return call ? { status: 'ok', call } : { status: 'error', message: ERROR_MESSAGE };
  }
  switch (response.status) {
    case 409:
      return { status: 'conflict', code: textOrNull(data.code) ?? '', message: message ?? ERROR_MESSAGE, call };
    case 400:
      return { status: 'invalid', message: message ?? 'The server refused this backup call.' };
    case 404:
      return { status: 'not_found', message: message ?? 'Backup call not found.' };
    case 401:
      return { status: 'unauthorized', message: message ?? 'Your session has ended. Please sign in again.' };
    default:
      return { status: 'error', message: message ?? ERROR_MESSAGE };
  }
}

async function listBackupCalls(token: string): Promise<BackupListResult> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${API_BASE_URL}/api/backup-calls`,
      { headers: headers(token) },
      BACKUP_LIST_TIMEOUT_MS,
    );
  } catch {
    return { status: 'offline' };
  }
  if (response.status === 401) return { status: 'unauthorized' };
  if (response.status === 404) return { status: 'not_found' };
  if (!response.ok) return { status: 'error' };
  const data: unknown = await response.json().catch(() => null);
  const calls = data && typeof data === 'object' ? (data as { calls?: unknown }).calls : null;
  if (!Array.isArray(calls)) return { status: 'error' };
  return {
    status: 'ok',
    calls: calls.map(parseBackupCall).filter((c): c is BackupCall => c !== null && c.status === 'open'),
  };
}

export type BackupAction = 'join' | 'arrived' | 'leave';

export interface BackupApi {
  /** GET: every open call, newest first. */
  list(): Promise<BackupListResult>;
  /** POST: makes a call. The same id again answers the stored call. */
  open(body: BackupCallBody): Promise<BackupResult>;
  close(id: string): Promise<BackupResult>;
  act(id: string, action: BackupAction): Promise<BackupResult>;
}

/** The requests with one rescuer's session token (never an `offline-` one). */
export function createBackupApi(token: string): BackupApi {
  const path = (id: string, action: string) => `/${encodeURIComponent(id)}/${action}`;
  return {
    list: () => listBackupCalls(token),
    open: (body) => backupRequest(token, '', body),
    close: (id) => backupRequest(token, path(id, 'close'), {}),
    act: (id, action) => backupRequest(token, path(id, action), {}),
  };
}
