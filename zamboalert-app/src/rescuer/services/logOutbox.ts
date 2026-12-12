// Rescuer field logs waiting to reach the dashboard. Kept on the phone so logs
// made offline survive the app being closed, and re-sent until the server
// stores them (the server ignores a repeat with the same client_id).
// No React Native imports, so it can be tested with plain `node --test`.
import type { RescuerLogPayload } from './rescuerLogs';

/** Most unsent logs kept per rescuer; the oldest are dropped past this. */
export const OUTBOX_MAX = 200;

export interface OutboxEntry {
  clientId: string;
  /** When the rescuer made the log (ISO); the dashboard shows this time. */
  recordedAt: string;
  payload: RescuerLogPayload;
  /**
   * A Safe log about a live SOS: the "safe" mark it made on this phone, so the
   * server's answer can confirm the mark or take it back. Never sent.
   */
  sosMark?: { entryId: string; at: number };
}

/** SecureStore keys allow letters, digits, ".", "-" and "_" only. */
export function storeKeyFor(prefix: string, userId: string): string {
  return `${prefix}_${userId.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

export function newLogClientId(now: number = Date.now(), rand: () => number = Math.random): string {
  const r = Math.floor(rand() * 36 ** 8).toString(36).padStart(8, '0');
  return `log_${now.toString(36)}_${r}`;
}

/** Adds a log, keeping at most `max` (newest win). */
export function addToOutbox(list: OutboxEntry[], entry: OutboxEntry, max: number = OUTBOX_MAX): OutboxEntry[] {
  const next = [...list.filter((e) => e.clientId !== entry.clientId), entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function removeFromOutbox(list: OutboxEntry[], clientIds: Iterable<string>): OutboxEntry[] {
  const gone = new Set(clientIds);
  return list.filter((e) => !gone.has(e.clientId));
}

/** The stored outbox, skipping anything damaged. */
export function parseOutbox(raw: unknown): OutboxEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is OutboxEntry =>
      !!e &&
      typeof e === 'object' &&
      typeof e.clientId === 'string' &&
      typeof e.recordedAt === 'string' &&
      !!e.payload &&
      typeof e.payload === 'object' &&
      (e.payload.log_type === 'casualty_count' || e.payload.log_type === 'victim_update'),
  );
}

export type SendOutcome = 'ok' | 'network' | 'unauthorized' | 'rejected';

/**
 * What to do after one send attempt:
 * - ok / rejected: remove it (stored, or the server will never accept it)
 * - network / unauthorized: keep it and stop this round (try again later)
 */
export function afterSend(outcome: SendOutcome): { remove: boolean; stop: boolean } {
  switch (outcome) {
    case 'ok':
    case 'rejected':
      return { remove: true, stop: false };
    default:
      return { remove: false, stop: true };
  }
}
