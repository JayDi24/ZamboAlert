import { API_BASE_URL } from '../../config';
import { fetchWithTimeout } from '../../services/fetchWithTimeout';

export type AssignmentStatus = 'assigned' | 'accepted' | 'arrived';
export type AssignmentTargetType = 'alert' | 'victim';

/** `target` for an SOS alert (targetType 'alert'). */
export interface AlertAssignmentTarget {
  name: string | null;
  lat: number | null;
  lng: number | null;
  disasterType: string | null;
  lastSeenAt: string | null;
  sosStatus: string | null;
}

/** `target` for a logged victim (targetType 'victim'): casualty log summary. */
export interface VictimAssignmentTarget {
  name?: string | null;
  location?: string | null;
  lat?: number | null;
  lng?: number | null;
  [key: string]: unknown;
}

export interface Assignment {
  targetType: AssignmentTargetType;
  targetId: string;
  targetName: string;
  status: AssignmentStatus;
  assignedAt: string | null;
  acceptedAt: string | null;
  arrivedAt: string | null;
  target: AlertAssignmentTarget | VictimAssignmentTarget | null;
}

/** Error from an assignment request; `message` is the server's message when it sent one. */
export class AssignmentRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AssignmentRequestError';
    this.status = status;
  }
}

async function assignmentRequest(
  token: string,
  path: string,
  method: 'GET' | 'POST',
): Promise<Assignment | null> {
  let response: Response;
  try {
    response = await fetchWithTimeout(`${API_BASE_URL}${path}`, {
      method,
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new AssignmentRequestError('Could not reach the server. Check your connection.', 0);
  }

  const data: unknown = await response.json().catch(() => null);
  const body = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;

  if (!response.ok) {
    const message =
      (typeof body.message === 'string' && body.message) ||
      (typeof body.error === 'string' && body.error) ||
      `Request failed (HTTP ${response.status}).`;
    throw new AssignmentRequestError(message, response.status);
  }

  const assignment = body.assignment;
  if (!assignment || typeof assignment !== 'object') return null;
  return assignment as Assignment;
}

/** True when the request never reached the server (offline, timeout). */
export function isNetworkError(error: unknown): boolean {
  return error instanceof AssignmentRequestError && error.status === 0;
}

/** GET /api/rescuers/me/assignment. Resolves null when nothing is assigned. */
export function fetchAssignment(token: string): Promise<Assignment | null> {
  return assignmentRequest(token, '/api/rescuers/me/assignment', 'GET');
}

/** POST /api/rescuers/me/assignment/accept. */
export function acceptAssignment(token: string): Promise<Assignment | null> {
  return assignmentRequest(token, '/api/rescuers/me/assignment/accept', 'POST');
}

/** POST /api/rescuers/me/assignment/arrived. */
export function markArrived(token: string): Promise<Assignment | null> {
  return assignmentRequest(token, '/api/rescuers/me/assignment/arrived', 'POST');
}
