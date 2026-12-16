// What the citizen said they need for the active SOS (need chips + a short
// description), kept on the phone for the life of that SOS so every heartbeat
// can carry it, and so details written offline still reach the server after a
// reconnect or an app restart. No React Native imports, so it can be tested with
// plain `node --test`.
//
// The queue does not send anything itself: POST /api/sos and the heartbeat
// PUT /api/sos/:id (AppStateContext) put `payload()` in their body and report
// back with noteSend. The app asks `flushDue()` every 30 s (and sends at once on
// foreground) for a PUT when the details still wait and no request carried them
// in the last 30 s. A newer edit replaces the older one; a 409 (SOS closed) or
// the SOS ending drops them; after 24 h unsent they are dropped too.

import type { SosDetailsDraft, SosDetailsStatus } from './sosDetails';
import { sanitizeDescription, sanitizeNeeds } from './sosNeeds';

export const SOS_DETAILS_KEY = 'zamboalert_sos_details';
/** Details not accepted within a day are dropped (the SOS is not resumed after a day either). */
export const SOS_DETAILS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Waiting details are re-sent this often when nothing else carried them. */
export const SOS_DETAILS_RETRY_MS = 30_000;

interface StoredDetails {
  v: 1;
  /** Which SOS these belong to (see sosDetailsKey). */
  sosKey: string;
  chipIds: string[];
  description: string;
  needs: number;
  /** Goes up with every edit; a send only counts for the version it carried. */
  version: number;
  /** When this version was made (ms). */
  editedAt: number;
  /** The server accepted this version. */
  sent: boolean;
}

/** The part of a request body the details add. */
export interface SosDetailsPayload {
  version: number;
  needs: number;
  description: string;
}

/** What the card shows. */
export interface SosDetailsState {
  status: SosDetailsStatus;
  chipIds: string[];
  description: string;
  needs: number;
  /** Waiting, and the last try to reach the server failed. */
  offline: boolean;
  /** The server closed this SOS: details can no longer be sent. */
  closed: boolean;
}

export const EMPTY_DETAILS_STATE: SosDetailsState = {
  status: 'none', chipIds: [], description: '', needs: 0, offline: false, closed: false,
};

interface DetailsQueueDeps {
  load: () => Promise<unknown>;
  save: (value: StoredDetails) => Promise<unknown>;
  clear: () => Promise<unknown>;
  now?: () => number;
}

/** The key of one SOS: the client id plus when it started (a new SOS may reuse the client id). */
export function sosDetailsKey(clientId: string, startedAt: number): string {
  return `${clientId}:${startedAt}`;
}

function parseStored(raw: unknown, sosKey: string, now: number): StoredDetails | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<StoredDetails>;
  if (s.v !== 1 || s.sosKey !== sosKey) return null;
  if (typeof s.version !== 'number' || !Number.isInteger(s.version) || s.version < 1) return null;
  if (typeof s.editedAt !== 'number' || now - s.editedAt >= SOS_DETAILS_MAX_AGE_MS) return null;
  const chipIds = Array.isArray(s.chipIds)
    ? s.chipIds.filter((id): id is string => typeof id === 'string' && !!id)
    : [];
  return {
    v: 1,
    sosKey,
    chipIds,
    description: sanitizeDescription(s.description),
    needs: sanitizeNeeds(s.needs),
    version: s.version,
    editedAt: s.editedAt,
    sent: s.sent === true,
  };
}

export function createSosDetailsQueue({ load, save, clear, now = Date.now }: DetailsQueueDeps) {
  let sosKey: string | null = null;
  let current: StoredDetails | null = null;
  let closed = false;
  let lastAttemptAt = 0;
  let lastFailed = false;
  const listeners = new Set<(state: SosDetailsState) => void>();

  function state(): SosDetailsState {
    if (!current) return { ...EMPTY_DETAILS_STATE, offline: false, closed };
    const status: SosDetailsStatus = current.sent ? 'sent' : 'pending';
    return {
      status,
      chipIds: [...current.chipIds],
      description: current.description,
      needs: current.needs,
      offline: status === 'pending' && lastFailed,
      closed,
    };
  }

  function notify() {
    const snapshot = state();
    for (const fn of listeners) fn(snapshot);
  }

  /** Calls a storage write now (so writes keep their order) and ignores its failure. */
  function store(write: () => unknown) {
    try {
      void Promise.resolve(write()).catch(() => undefined);
    } catch {
      // The phone refused; the details stay in memory for this run.
    }
  }

  function forget() {
    current = null;
    store(clear);
  }

  /** Unsent details older than a day are dropped. */
  function expire(): boolean {
    if (current && !current.sent && now() - current.editedAt >= SOS_DETAILS_MAX_AGE_MS) {
      forget();
      notify();
      return true;
    }
    return false;
  }

  return {
    /**
     * A new SOS (`resume` false) starts with no details; never waits. A resumed
     * SOS gets back what was kept for it on the phone.
     */
    begin(key: string, resume: boolean): Promise<void> {
      sosKey = key;
      closed = false;
      lastAttemptAt = 0;
      lastFailed = false;
      if (!resume) {
        forget();
        notify();
        return Promise.resolve();
      }
      current = null;
      notify();
      return Promise.resolve()
        .then(load)
        .catch(() => null)
        .then((raw) => {
          // Another SOS began, or details were edited, while reading.
          if (sosKey !== key || current) return;
          current = parseStored(raw, key, now());
          if (!current) store(clear);
          notify();
        });
    },

    /** The citizen pressed Send details: this replaces any earlier version. */
    edit(draft: SosDetailsDraft & { needs: number }): void {
      if (!sosKey || closed) return;
      current = {
        v: 1,
        sosKey,
        chipIds: [...draft.chipIds],
        description: sanitizeDescription(draft.description),
        needs: sanitizeNeeds(draft.needs),
        version: (current?.version ?? 0) + 1,
        editedAt: now(),
        sent: false,
      };
      // Due at once, whatever was tried before.
      lastAttemptAt = 0;
      const saved = current;
      store(() => save(saved));
      notify();
    },

    /** What a POST / heartbeat should carry; null when there are no details. */
    payload(): SosDetailsPayload | null {
      if (!current || expire()) return null;
      return { version: current.version, needs: current.needs, description: current.description };
    },

    /**
     * Every SOS request reports here: `version` is the details version its body
     * carried (null: none), `ok` whether the server accepted it. Only a request
     * that carried the newest version counts as a try of the details, so an
     * edit made while an older request was on its way is still due at once.
     */
    noteSend(version: number | null, ok: boolean): void {
      if (current && version !== null && current.version === version) lastAttemptAt = now();
      const wasFailed = lastFailed;
      lastFailed = !ok;
      if (ok && current && version !== null && current.version === version && !current.sent) {
        const saved: StoredDetails = { ...current, sent: true };
        current = saved;
        store(() => save(saved));
        notify();
        return;
      }
      if (wasFailed !== lastFailed && current && !current.sent) notify();
    },

    /** True when waiting details should be sent now (no request carried this version for 30 s). */
    flushDue(): boolean {
      if (!current || current.sent || closed || expire()) return false;
      return now() - lastAttemptAt >= SOS_DETAILS_RETRY_MS - 1000;
    },

    /** Details wait for the server. */
    pending(): boolean {
      return !!current && !current.sent && !closed;
    },

    /** The server closed this SOS (409, resolved, cancelled): drop the details quietly. */
    drop(): void {
      closed = true;
      forget();
      notify();
    },

    /** The SOS ended on the phone: drop everything. */
    end(): void {
      sosKey = null;
      closed = false;
      lastFailed = false;
      forget();
      notify();
    },

    state,

    subscribe(fn: (state: SosDetailsState) => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

export type SosDetailsQueue = ReturnType<typeof createSosDetailsQueue>;
