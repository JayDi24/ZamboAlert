import { API_BASE_URL } from '../../config';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';
import type { PodVictim } from './podVictims';
import { sanitizeDescription, sanitizeNeeds } from '../../services/sosNeeds';

/** A read that takes longer gives up, so a dead link fails fast and the next poll runs. */
export const TELEMETRY_TIMEOUT_MS = 10_000;

export interface PodTelemetry {
  nodeId: string;
  gatewayId?: string;
  seq: number;
  msgType: number;
  fix: boolean;
  lat: number | null;
  lng: number | null;
  gatewayLat: number;
  gatewayLng: number;
  sats: number;
  bleVictims: number;
  nearestRssi: number;
  nearestVictimId: string;
  victimStatus: number;
  hopCount: number;
  loraRssi: number;
  loraSnr: number;
  /** SOS button pressed on the nearest phone (from its BLE beacon); null if unknown. */
  disasterType?: string | null;
  /** The pod's GPS HDOP (lower is better); null/absent when unknown. */
  hdop?: number | null;
  /**
   * The named phone's (nearestVictimId) own GPS, from its beacon; null/absent
   * when the packet carries none. Folded into `victims` by mergePodVictims.
   */
  victimLat?: number | null;
  victimLng?: number | null;
  /** Metres (255 = 255 m or worse); null when unknown. */
  victimAccuracy?: number | null;
  receivedAt: string;
  /** Every SOS phone the pod hears, by name (pods name one per packet, in turn). */
  victims?: PodVictim[];
  /**
   * The rescuer who registered this pod (GET /api/telemetry only); null or
   * absent when none, for citizen virtual pods, and for Bluetooth reports.
   */
  owner?: PodOwner | null;
}

/** A pod's registered rescuer. Position fields are null unless `online`. */
export interface PodOwner {
  rescuerId: number;
  name: string;
  status: string | null;
  /** That rescuer's app uploaded a location in the last 60 s. */
  online: boolean;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  heading: number | null;
  locationUpdatedAt: string | null;
}

export type CitizenSosStatus = 'active' | 'assigned' | 'accepted' | 'arrived' | 'resolved' | 'cancelled';

export interface CitizenSosReport {
  id: string;
  name: string;
  // null when the phone had no GPS fix ("location unavailable")
  lat: number | null;
  lng: number | null;
  disasterType: string;
  status: CitizenSosStatus | string;
  createdAt: string;
  lastSeenAt: string;
  /** Same value as lastSeenAt; kept for older callers. */
  receivedAt: string;
  /** true when the phone has not checked in for over 10 minutes. */
  stale: boolean;
  assignedRescuerId: number | null;
  assignedRescuerName: string | null;
  assignedAt: string | null;
  acceptedAt: string | null;
  arrivedAt: string | null;
  resolvedAt: string | null;
  /**
   * What the citizen said they need: bitmask 0-255 (src/services/sosNeeds.ts),
   * 0 = none or an older server without the field.
   */
  needs: number;
  /** The citizen's own words, plain text (max 140); null when none. */
  description: string | null;
}

/**
 * One GET /api/sos item with `needs` and `description` made safe: the mask
 * 0-255 (anything else 0) and the text flattened to one plain line ('' -> null).
 * An older server without the fields gives needs 0 and description null.
 */
export function parseCitizenSos(item: unknown): CitizenSosReport {
  const raw = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
  const description = sanitizeDescription(raw.description);
  return {
    ...(raw as unknown as CitizenSosReport),
    needs: sanitizeNeeds(raw.needs),
    description: description ? description : null,
  };
}

/** Thrown by the telemetry reads when the backend rejects the session token (401/403). */
export class TelemetryAuthError extends Error {
  status: number;
  constructor(status: number) {
    super(`Telemetry request was not authorized (${status}).`);
    this.name = 'TelemetryAuthError';
    this.status = status;
  }
}

function authHeaders(token: string): Record<string, string> {
  return { Accept: 'application/json', Authorization: `Bearer ${token}` };
}

function isPodTelemetry(value: unknown): value is PodTelemetry {
  if (typeof value !== 'object' || value === null) return false;
  const report = value as Record<string, unknown>;
  return (
    typeof report.nodeId === 'string' &&
    typeof report.seq === 'number' &&
    typeof report.msgType === 'number' &&
    typeof report.fix === 'boolean' &&
    (report.lat === null || typeof report.lat === 'number') &&
    (report.lng === null || typeof report.lng === 'number') &&
    typeof report.gatewayLat === 'number' &&
    typeof report.gatewayLng === 'number' &&
    typeof report.sats === 'number' &&
    typeof report.bleVictims === 'number' &&
    typeof report.nearestRssi === 'number' &&
    typeof report.nearestVictimId === 'string' &&
    typeof report.victimStatus === 'number' &&
    typeof report.hopCount === 'number' &&
    typeof report.loraRssi === 'number' &&
    typeof report.loraSnr === 'number' &&
    typeof report.receivedAt === 'string'
  );
}

/** GET /api/telemetry (requires a rescuer or official token). Throws TelemetryAuthError on 401/403. */
export async function fetchPodTelemetry(token: string): Promise<PodTelemetry[]> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/telemetry`,
    { headers: authHeaders(token) },
    TELEMETRY_TIMEOUT_MS,
  );
  if (response.status === 401 || response.status === 403) {
    throw new TelemetryAuthError(response.status);
  }
  if (!response.ok) {
    throw new Error(`Gateway telemetry request failed (${response.status}).`);
  }

  const payload: unknown = await response.json();
  if (!Array.isArray(payload) || !payload.every(isPodTelemetry)) {
    throw new Error('Gateway returned telemetry in an unexpected format.');
  }
  return payload;
}

/**
 * GET /api/sos (requires a rescuer or official token).
 * Throws TelemetryAuthError on 401/403, and an Error on any other failure
 * (offline, timeout, server error, bad answer), so the caller keeps the last
 * list it had instead of wiping every SOS pin when the signal drops.
 */
export async function fetchCitizenSos(token: string): Promise<CitizenSosReport[]> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/sos`,
    { headers: authHeaders(token) },
    TELEMETRY_TIMEOUT_MS,
  );
  if (response.status === 401 || response.status === 403) {
    throw new TelemetryAuthError(response.status);
  }
  if (!response.ok) {
    throw new Error(`Citizen SOS request failed (${response.status}).`);
  }
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error('Citizen SOS response was not a list.');
  }
  return payload.map(parseCitizenSos);
}
