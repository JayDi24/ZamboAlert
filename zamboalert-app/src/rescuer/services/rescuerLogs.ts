import { API_BASE_URL } from '../../config';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';

export interface RescuerLogPayload {
  log_type: 'casualty_count' | 'victim_update';
  disaster_type?: string;
  casualty_count?: number;
  victim_label?: string;
  victim_status?: string;
  notes?: string;
  latitude?: number;
  longitude?: number;
  message?: string;
  /** Phone-made id: the server stores a log once even if it is sent again. */
  client_id?: string;
  /** When the log was made (ISO), for logs that reach the server later. */
  recorded_at?: string;
  /**
   * How long ago (ms) the log was made, measured on this phone at send time.
   * Unlike recorded_at it does not depend on the phone clock being right.
   */
  age_ms?: number;
  /** victim_update about a server SOS: its citizen_sos id. Status 'safe' closes it. */
  sos_id?: string;
  /** victim_update about a pod or Bluetooth SOS with no server id: the citizen's name and SOS type. */
  sos_match_name?: string;
  sos_match_type?: string;
}

/** `age_ms` for a log made at `recordedAt` (ISO), or nothing if that time is unreadable. */
export function logAge(recordedAt: string | null | undefined, now = Date.now()): { age_ms?: number } {
  const at = Date.parse(recordedAt ?? '');
  return Number.isFinite(at) ? { age_ms: Math.max(0, Math.round(now - at)) } : {};
}

/**
 * Outcome of one log upload.
 * - ok:           stored (201, or 200 for a repeat of a stored log)
 * - network:      no answer (offline, timeout) or a server error; try again later
 * - unauthorized: 401, sign in again; keep the log
 * - rejected:     any other 4xx; the server will never accept this log
 */
export type RescuerLogResult = 'ok' | 'network' | 'unauthorized' | 'rejected';

/**
 * One upload's outcome, plus the SOS ids the server closed for it
 * (`sos_resolved`). sosResolved is null unless the outcome is ok and the
 * server sent the list (older servers do not).
 */
export interface RescuerLogReply {
  result: RescuerLogResult;
  sosResolved: string[] | null;
}

/** The `sos_resolved` list of a server answer, or null when it has none. */
export function readSosResolved(body: unknown): string[] | null {
  const list = body && typeof body === 'object' ? (body as { sos_resolved?: unknown }).sos_resolved : undefined;
  if (!Array.isArray(list)) return null;
  return list.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * POST a rescuer field log so it appears in the web dashboard's Reports & Analytics.
 * Never throws.
 */
export async function postRescuerLog(token: string, payload: RescuerLogPayload): Promise<RescuerLogReply> {
  const reply = (result: RescuerLogResult, sosResolved: string[] | null = null) => ({ result, sosResolved });
  if (!token || token.startsWith('offline-')) return reply('unauthorized');
  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/api/logs/rescuer`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      const body = await response.json().catch(() => null);
      return reply('ok', readSosResolved(body));
    }
    console.warn(`Rescuer log upload failed (${response.status}).`);
    if (response.status === 401) return reply('unauthorized');
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      return reply('rejected');
    }
    return reply('network');
  } catch (error) {
    console.warn('Rescuer log upload failed', error);
    return reply('network');
  }
}
