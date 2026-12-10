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
  /** victim_update about a server SOS: its citizen_sos id. Status 'safe' closes it. */
  sos_id?: string;
  /** victim_update about a pod or Bluetooth SOS with no server id: the citizen's name and SOS type. */
  sos_match_name?: string;
  sos_match_type?: string;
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
 * POST a rescuer field log so it appears in the web dashboard's Reports & Analytics.
 * Never throws.
 */
export async function postRescuerLog(token: string, payload: RescuerLogPayload): Promise<RescuerLogResult> {
  if (!token || token.startsWith('offline-')) return 'unauthorized';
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
    if (response.ok) return 'ok';
    console.warn(`Rescuer log upload failed (${response.status}).`);
    if (response.status === 401) return 'unauthorized';
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      return 'rejected';
    }
    return 'network';
  } catch (error) {
    console.warn('Rescuer log upload failed', error);
    return 'network';
  }
}
