// The active SOS as kept on the phone, so killing or restarting the app does not
// silently end it. No React Native imports, so it can be tested with plain
// `node --test`.

import { isBeaconSession } from './sosBeacon';

export const SAVED_SOS_KEY = 'zamboalert_active_sos';
/** An SOS older than this is not resumed (the person had a day to stop it). */
export const SAVED_SOS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DISASTERS = new Set(['earthquake', 'flood', 'landslide']);

export interface SavedSos {
  v: 1;
  userId: string;
  type: string;
  clientId: string;
  startedAt: number;
  /** Server SOS id and owner key, once the SOS reached the server. */
  sosId: string | null;
  ownerKey: string | null;
  /** Session byte of the Bluetooth beacon, so a resumed SOS keeps it. */
  beaconSession?: number | null;
}

/** The saved SOS if it belongs to this user and may be resumed, otherwise null. */
export function parseSavedSos(raw: unknown, userId: string | null | undefined, now: number): SavedSos | null {
  if (!raw || typeof raw !== 'object' || !userId) return null;
  const s = raw as Partial<SavedSos>;
  if (s.v !== 1 || s.userId !== userId) return null;
  if (typeof s.type !== 'string' || !DISASTERS.has(s.type)) return null;
  if (typeof s.clientId !== 'string' || !s.clientId) return null;
  if (typeof s.startedAt !== 'number' || s.startedAt > now + 60_000 || now - s.startedAt > SAVED_SOS_MAX_AGE_MS) {
    return null;
  }
  const sosId = typeof s.sosId === 'string' && s.sosId ? s.sosId : null;
  const ownerKey = typeof s.ownerKey === 'string' && s.ownerKey ? s.ownerKey : null;
  // An id without its key (or the reverse) cannot be used; start over on the server.
  return {
    v: 1,
    userId,
    type: s.type,
    clientId: s.clientId,
    startedAt: s.startedAt,
    sosId: sosId && ownerKey ? sosId : null,
    ownerKey: sosId && ownerKey ? ownerKey : null,
    beaconSession: isBeaconSession(s.beaconSession) ? s.beaconSession : null,
  };
}
