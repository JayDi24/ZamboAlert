// Decides whether a login saved on the phone may be restored. No React Native
// imports here, so it can be tested with plain `node --test`.
import type { PublicUser, SessionDetails } from '../context/AuthContext';

export type StoredAuth = { user: PublicUser; session: SessionDetails };

/** Returns the saved login, or null when it is missing, damaged or expired. */
export function parseStoredAuth(raw: string | null, now: number): StoredAuth | null {
  if (!raw) return null;
  let data: Partial<StoredAuth> | null;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const user = data?.user;
  const session = data?.session;
  if (!user || !session) return null;
  if (!user.id || (user.role !== 'citizen' && user.role !== 'rescuer')) return null;
  // Offline demo tokens are made on the phone; the server would never accept them.
  if (!session.token || session.token.startsWith('offline-')) return null;
  if (typeof session.expiresAt !== 'number' || session.expiresAt <= now) return null;
  return { user, session };
}
