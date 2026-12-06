import { API_BASE_URL } from '../../config';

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
  receivedAt: string;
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
  const response = await fetch(`${API_BASE_URL}/api/telemetry`, {
    headers: authHeaders(token),
  });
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
 * Throws TelemetryAuthError on 401/403; any other failure returns [].
 */
export async function fetchCitizenSos(token: string): Promise<CitizenSosReport[]> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/sos`, {
      headers: authHeaders(token),
    });
  } catch (error) {
    console.warn('Failed to fetch citizen SOS reports', error);
    return [];
  }
  if (response.status === 401 || response.status === 403) {
    throw new TelemetryAuthError(response.status);
  }
  if (!response.ok) return [];

  try {
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) return [];
    return payload as CitizenSosReport[];
  } catch (error) {
    console.warn('Citizen SOS response was not valid JSON', error);
    return [];
  }
}
