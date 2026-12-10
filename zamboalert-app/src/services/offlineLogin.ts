// Signing in with no signal. After a successful online login the phone keeps a
// salted, stretched hash of the password together with the server's session
// (encrypted, via expo-secure-store). With no network, the same email,
// password and role reopen that session until it expires (7 days), so a
// phone that logged out in the field can sign back in.
// A phone that never signed in online cannot: it has nothing to check against.
// No React Native imports, so it can be tested with plain `node --test`.
import { sha256, utf8 } from './sha256';
import type { StoredAuth } from './storedSession';

export const OFFLINE_LOGINS_KEY = 'zamboalert_offline_logins';
/** Accounts remembered per phone (most recent first). */
export const OFFLINE_LOGINS_MAX = 3;
/** Hash rounds: slows guessing if the phone's storage is ever read. */
export const OFFLINE_HASH_ROUNDS = 2000;

export interface OfflineLoginRecord {
  v: 1;
  email: string;
  role: string;
  salt: string;
  hash: string;
  auth: StoredAuth;
}

export function hashOfflinePassword(password: string, salt: string, rounds: number = OFFLINE_HASH_ROUNDS): string {
  let h = sha256(utf8(`${salt}:${password}`));
  for (let i = 1; i < rounds; i++) h = sha256(salt + h);
  return h;
}

export function newSalt(rand: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < 4; i++) s += Math.floor(rand() * 2 ** 32).toString(16).padStart(8, '0');
  return s;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Adds (or replaces) this account's record, keeping the newest few. */
export function rememberLogin(
  records: OfflineLoginRecord[],
  email: string,
  password: string,
  role: string,
  auth: StoredAuth,
  salt: string,
  rounds: number = OFFLINE_HASH_ROUNDS,
): OfflineLoginRecord[] {
  const record: OfflineLoginRecord = {
    v: 1,
    email: normalizeEmail(email),
    role,
    salt,
    hash: hashOfflinePassword(password, salt, rounds),
    auth,
  };
  const others = records.filter((r) => !(r.email === record.email && r.role === role));
  return [record, ...others].slice(0, OFFLINE_LOGINS_MAX);
}

/** Drops every record of this user (account removed or session revoked). */
export function forgetLogin(records: OfflineLoginRecord[], userId: string): OfflineLoginRecord[] {
  return records.filter((r) => r.auth?.user?.id !== userId);
}

export function parseOfflineLogins(raw: unknown): OfflineLoginRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is OfflineLoginRecord =>
      !!r &&
      r.v === 1 &&
      typeof r.email === 'string' &&
      typeof r.role === 'string' &&
      typeof r.salt === 'string' &&
      typeof r.hash === 'string' &&
      !!r.auth &&
      !!r.auth.user &&
      !!r.auth.session,
  );
}

export type OfflineLoginResult =
  | { ok: true; auth: StoredAuth }
  | { ok: false; reason: 'unknown' | 'wrong_password' | 'expired' | 'pending' };

/**
 * Checks a login against the remembered accounts.
 * - unknown:        this phone never signed in to this account (and role) online
 * - wrong_password: the password does not match the one last used online
 * - expired:        the saved session ran out; sign in online again
 * - pending:        rescuer not yet approved
 */
export function checkOfflineLogin(
  records: OfflineLoginRecord[],
  email: string,
  password: string,
  role: string,
  now: number,
  rounds: number = OFFLINE_HASH_ROUNDS,
): OfflineLoginResult {
  const record = records.find((r) => r.email === normalizeEmail(email) && r.role === role);
  if (!record) return { ok: false, reason: 'unknown' };
  if (hashOfflinePassword(password, record.salt, rounds) !== record.hash) {
    return { ok: false, reason: 'wrong_password' };
  }
  const { session, user } = record.auth;
  if (typeof session.expiresAt !== 'number' || session.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (user.role === 'rescuer' && user.isRescuerVerified === false) return { ok: false, reason: 'pending' };
  return { ok: true, auth: record.auth };
}

/** Puts the edited profile into this user's saved records, so an offline sign-in shows it. */
export function updateRememberedUser<U extends { id: string }>(
  records: OfflineLoginRecord[],
  user: U,
): OfflineLoginRecord[] {
  return records.map((r) =>
    r.auth?.user?.id === user.id ? { ...r, auth: { ...r.auth, user: { ...r.auth.user, ...user } } } : r,
  );
}
