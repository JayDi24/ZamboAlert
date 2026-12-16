import { API_BASE_URL } from '../config';

export type BroadcastPriority = 'emergency' | 'advisory' | 'info';

export type Broadcast = {
  id: number;
  message: string;
  priority: BroadcastPriority;
  audience: 'all' | 'rescuer' | 'citizen';
  /** Disaster type of a warning ('earthquake', 'flood', ...); null = general message. */
  hazard?: string | null;
  /** SQLite UTC timestamp: "YYYY-MM-DD HH:MM:SS". */
  created_at: string;
};

/**
 * Recent broadcasts addressed to this phone's role (last 24 h on the server).
 * Returns null when the request fails, so callers can keep what they have.
 */
export async function fetchBroadcastInbox(token: string): Promise<Broadcast[] | null> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/broadcasts/inbox`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.broadcasts) ? (data.broadcasts as Broadcast[]) : null;
  } catch {
    return null;
  }
}

/** Milliseconds since epoch for a SQLite UTC timestamp. */
export function broadcastTime(createdAt: string): number {
  return new Date(`${createdAt.replace(' ', 'T')}Z`).getTime();
}
